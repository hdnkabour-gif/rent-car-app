import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

/**
 * Daily backup INSIDE the service that owns STORAGE_DIR (/data on Railway): a separate cron service would
 * not see the files. Opt-in with BACKUP_DAILY_AT=HH:MM (local time in BACKUP_TIMEZONE). The run is the
 * same `backup` script (encryption, off-site copy, backup_runs record, manager warning on failure). A
 * PostgreSQL advisory lock makes sure only one instance runs it if the service is ever scaled.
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
  try {
    const got = (await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY])).rows[0]!.ok;
    if (!got) return { ran: false };
    try { return { ran: true, code: await job() }; } finally { await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]); }
  } finally { client.release(); }
}

export function runBackupScript(script = BACKUP_SCRIPT, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], { env, stdio: 'inherit' });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  });
}

export function startBackupScheduler(opts: { db: pg.Pool; at: string; timeZone: string; logger: Logger; job?: () => Promise<number>; now?: () => Date }): { stop: () => void; next: () => Date } {
  const now = opts.now ?? (() => new Date());
  const job = opts.job ?? (() => runBackupScript());
  let timer: NodeJS.Timeout | undefined;
  let next = nextRunAt(now(), opts.at, opts.timeZone);
  const arm = () => {
    next = nextRunAt(now(), opts.at, opts.timeZone);
    opts.logger.info({ nextBackupAt: next.toISOString(), timeZone: opts.timeZone }, 'Daily backup scheduled');
    timer = setTimeout(fire, Math.min(Math.max(next.getTime() - now().getTime(), 1000), 2_147_000_000));
    timer.unref();
  };
  const fire = async () => {
    if (now().getTime() < next.getTime() - 1000) { arm(); return; }   // long timers are capped: re-arm
    try {
      const r = await runExclusive(opts.db, job);
      if (!r.ran) opts.logger.info({}, 'Daily backup skipped: another instance holds the lock');
      else if (r.code === 0) opts.logger.info({}, 'Daily backup finished');
      else opts.logger.error({ exitCode: r.code }, 'Daily backup FAILED (recorded in backup_runs; the manager is warned)');
    } catch (err) {
      opts.logger.error({ err: { message: (err as Error).message } }, 'Daily backup could not start');
    }
    arm();
  };
  arm();
  return { stop: () => timer && clearTimeout(timer), next: () => next };
}
