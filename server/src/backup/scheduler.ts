import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

/**
 * Daily backup INSIDE the service that owns STORAGE_DIR (/data on Railway): a separate cron service would
 * not see the files. Opt-in with BACKUP_DAILY_AT=HH:MM (local time in BACKUP_TIMEZONE). The run is the
 * same `backup` script (encryption, off-site copy, backup_runs record, manager warning on failure).
 *
 * Success (release review #42-03): when the off-site copy is required, a run counts as successful ONLY if
 * ok AND encrypted AND offsite_ok IS TRUE. The backup script records ok=true for a valid local copy even when
 * the off-site copy failed (it then exits 3); that run is a FAILURE here and is retried. Without a required
 * off-site copy, ok AND encrypted is enough (local-only semantics unchanged apart from encryption).
 *
 * Reliability (release review #42): the scheduler CHECKS every few minutes instead of arming one timer:
 *  - catch-up: if today's slot has passed (e.g. the service was down at 02:00) and backup_runs has no
 *    successful run since that slot, it runs now;
 *  - the whole decision (success, attempts, retry delay) is re-evaluated inside a PostgreSQL advisory lock,
 *    so a second instance or a restart sees what was recorded and does not start an extra run;
 *  - bounded retry: a failed run is retried after BACKUP_RETRY_MINUTES, at most MAX_ATTEMPTS per slot. The
 *    attempts are counted from backup_runs, so the counter and the delay survive a restart: an attempt that
 *    left no row (the job could not start, or crashed) is recorded as a failed row by the scheduler;
 *  - after MAX_ATTEMPTS, each instance logs a "FAILED after N attempts" error (not guaranteed to be one
 *    message globally); the manager also sees the failed backup in the app;
 *  - the "day" is the window from one local slot to the next (DST-safe: 23 h or 25 h days);
 *  - stop() also prevents any re-arm after an in-flight run.
 * Not "exactly once" and not a guarantee: if the lock-holding connection is lost while a backup runs, another
 * instance may start a second backup; if every attempt fails, the day has no backup and the alert/warning fire.
 */
const LOCK_KEY = 72_410_002;
const here = path.dirname(fileURLToPath(import.meta.url));
export const BACKUP_SCRIPT = path.resolve(here, '../scripts/backup.js');

/** Local wall-clock parts of `instant` in `timeZone`. */
function localParts(instant: Date, timeZone: string) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(instant).map((x) => [x.type, x.value]));
  return { y: +p.year!, mo: +p.month!, d: +p.day!, h: +p.hour!, mi: +p.minute!, s: +p.second! };
}

/** UTC instant at which the wall clock of `timeZone` shows y-mo-d h:mi (offset resolved for that date). */
function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, timeZone: string): Date {
  let guess = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 3; i++) {
    const l = localParts(new Date(guess), timeZone);
    const diff = Date.UTC(l.y, l.mo - 1, l.d, l.h, l.mi) - Date.UTC(y, mo - 1, d, h, mi);
    if (diff === 0) break;
    guess -= diff;
  }
  return new Date(guess);
}

/** Next instant strictly after `now` when local time in `timeZone` is `at` (HH:MM). */
export function nextRunAt(now: Date, at: string, timeZone: string): Date {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(at);
  if (!m) throw new Error('BACKUP_DAILY_AT must be HH:MM');
  const l = localParts(now, timeZone);
  for (let add = 0; add < 3; add++) {
    const day = new Date(Date.UTC(l.y, l.mo - 1, l.d + add));
    const t = zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), +m[1]!, +m[2]!, timeZone);
    if (t.getTime() > now.getTime()) return t;
  }
  throw new Error('could not compute the next backup time');
}

interface Logger { info: (o: object, m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void }

/** Runs `job` once if this instance obtains the lock; returns whether it ran. */
export async function runExclusive(db: pg.Pool, job: () => Promise<number>): Promise<{ ran: boolean; code?: number }> {
  const client = await db.connect();
  client.on('error', () => undefined);   // a lost lock connection must not crash the server (at-least-once)
  try {
    const got = (await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY])).rows[0]!.ok;
    if (!got) return { ran: false };
    try { return { ran: true, code: await job() }; } finally { await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined); }
  } finally { client.release(true); }
}

export function runBackupScript(script = BACKUP_SCRIPT, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], { env, stdio: 'inherit' });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  });
}

/** The most recent slot at or before `now` (today's if it has passed, otherwise yesterday's). */
export function latestSlotAtOrBefore(now: Date, at: string, timeZone: string): Date {
  let t = nextRunAt(new Date(now.getTime() - 50 * 3_600_000), at, timeZone);
  let last = t;
  while (t.getTime() <= now.getTime()) { last = t; t = nextRunAt(t, at, timeZone); }
  return last;
}

export const MAX_ATTEMPTS = 3;

interface SlotState { ok: number; failed: number; lastFailAt: Date | null }
/** Runs recorded in [slot, next slot): successful ones per the success rule, every other one is a failure. */
async function slotState(db: Pick<pg.Pool, 'query'>, slot: Date, nextSlot: Date, offsiteRequired: boolean): Promise<SlotState> {
  const success = offsiteRequired ? 'ok AND encrypted AND offsite_ok IS TRUE' : 'ok AND encrypted';
  const { rows } = await db.query<{ ok: string; failed: string; last_fail: Date | null }>(
    `SELECT count(*) FILTER (WHERE ${success}) AS ok, count(*) FILTER (WHERE NOT (${success})) AS failed,
            max(started_at) FILTER (WHERE NOT (${success})) AS last_fail
       FROM backup_runs WHERE started_at >= $1 AND started_at < $2`, [slot, nextSlot]);
  return { ok: Number(rows[0]!.ok), failed: Number(rows[0]!.failed), lastFailAt: rows[0]!.last_fail };
}
type Decision = 'done' | 'gave-up' | 'waiting' | 'run';
function decide(st: SlotState, nowMs: number, retryMs: number): Decision {
  if (st.ok > 0) return 'done';
  if (st.failed >= MAX_ATTEMPTS) return 'gave-up';
  if (st.lastFailAt && nowMs - new Date(st.lastFailAt).getTime() < retryMs) return 'waiting';
  return 'run';
}

export interface SchedulerOptions {
  db: pg.Pool; at: string; timeZone: string; logger: Logger;
  /** Same as BACKUP_OFFSITE_REQUIRED: success then requires offsite_ok IS TRUE. */
  offsiteRequired?: boolean;
  job?: () => Promise<number>; now?: () => Date;
  checkEveryMs?: number; retryMinutes?: number;
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void } | NodeJS.Timeout;
  clearTimer?: (t: unknown) => void;
}

export function startBackupScheduler(opts: SchedulerOptions): { stop: () => void; next: () => Date; tick: () => Promise<'ran' | 'done' | 'waiting' | 'gave-up' | 'locked' | 'stopped'> } {
  const now = opts.now ?? (() => new Date());
  const job = opts.job ?? (() => runBackupScript());
  const every = opts.checkEveryMs ?? 5 * 60_000;
  const retryMs = (opts.retryMinutes ?? 30) * 60_000;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  let stopped = false, timer: unknown, running = false;
  const offsiteRequired = opts.offsiteRequired ?? true;
  const alerted = new Set<number>();
  // An attempt that leaves no backup_runs row (could not start, crashed before recording) is recorded here,
  // so attempts and the retry delay are persistent and survive restarts.
  const recordFailure = async (startedAt: Date, message: string) => {
    await opts.db.query('INSERT INTO backup_runs (started_at, ok, encrypted, message) VALUES ($1, false, false, $2)', [startedAt, message.slice(0, 1000)]);
  };
  const tick = async (): Promise<'ran' | 'done' | 'waiting' | 'gave-up' | 'locked' | 'stopped'> => {
    if (stopped) return 'stopped';
    if (running) return 'waiting';
    const slot = latestSlotAtOrBefore(now(), opts.at, opts.timeZone), key = slot.getTime();
    const nextSlot = nextRunAt(slot, opts.at, opts.timeZone);
    const outside = decide(await slotState(opts.db, slot, nextSlot, offsiteRequired), now().getTime(), retryMs);
    if (outside === 'gave-up' && !alerted.has(key)) {
      alerted.add(key);
      opts.logger.error({ slot: slot.toISOString(), attempts: MAX_ATTEMPTS }, `Daily backup FAILED after ${MAX_ATTEMPTS} attempts: no successful backup for this day`);
    }
    if (outside !== 'run') return outside;
    running = true;
    try {
      const r = await runExclusive(opts.db, async () => {
        // Re-evaluate the WHOLE decision under the lock: another instance may have succeeded or failed meanwhile.
        const inside = decide(await slotState(opts.db, slot, nextSlot, offsiteRequired), now().getTime(), retryMs);
        if (inside !== 'run') return inside === 'done' ? -1 : -2;
        const startedAt = now();
        const before = Number((await opts.db.query<{ n: string }>('SELECT count(*) AS n FROM backup_runs WHERE started_at >= $1 AND started_at < $2', [slot, nextSlot])).rows[0]!.n);
        let code: number;
        try { code = await job(); } catch (err) { code = 1; opts.logger.error({ err: { message: (err as Error).message } }, 'Daily backup could not start'); }
        const after = Number((await opts.db.query<{ n: string }>('SELECT count(*) AS n FROM backup_runs WHERE started_at >= $1 AND started_at < $2', [slot, nextSlot])).rows[0]!.n);
        if (code !== 0 && after === before) await recordFailure(startedAt, `scheduled backup failed before recording a run (exit ${code})`);
        return code;
      });
      if (!r.ran) { opts.logger.info({}, 'Daily backup skipped: another instance holds the lock'); return 'locked'; }
      if (r.code === -1) return 'done';
      if (r.code === -2) return 'waiting';
      if (r.code === 0) opts.logger.info({ slot: slot.toISOString() }, 'Daily backup finished');
      else opts.logger.error({ exitCode: r.code, slot: slot.toISOString() }, r.code === 3
        ? 'Daily backup: local copy OK but the OFF-SITE copy FAILED (counted as a failure; will retry)'
        : 'Daily backup FAILED (recorded in backup_runs; the manager is warned); will retry');
      return 'ran';
    } catch (err) {
      opts.logger.error({ err: { message: (err as Error).message } }, 'Daily backup check failed');
      return 'waiting';
    } finally { running = false; }
  };
  const loop = () => {
    if (stopped) return;
    timer = setTimer(() => { void tick().catch((err: Error) => opts.logger.error({ err: { message: err.message } }, 'Daily backup check failed')).finally(loop); }, every);
    (timer as { unref?: () => void })?.unref?.();
  };
  opts.logger.info({ nextBackupAt: nextRunAt(now(), opts.at, opts.timeZone).toISOString(), timeZone: opts.timeZone, checkEveryMinutes: every / 60_000 }, 'Daily backup scheduled');
  void tick().catch((err: Error) => opts.logger.error({ err: { message: err.message } }, 'Daily backup check failed')).finally(loop);   // catch-up at start
  return { stop: () => { stopped = true; if (timer) clearTimer(timer); }, next: () => nextRunAt(now(), opts.at, opts.timeZone), tick };
}
