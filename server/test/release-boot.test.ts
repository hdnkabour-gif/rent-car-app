import { cpSync, mkdtempSync, writeFileSync, readdirSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootProblems } from '../src/boot.js';
import { MIGRATIONS_DIR } from '../src/db/migrate.js';
import { latestSlotAtOrBefore, MAX_ATTEMPTS, nextRunAt, runExclusive, startBackupScheduler } from '../src/backup/scheduler.js';
import { applyRuntimeGrants } from '../src/db/migrate.js';
import { loadConfig } from '../src/config.js';
import { setupTestApp, type TestContext } from './helpers.js';

// Pre-activation review 2026-11-30: the web process never migrates and never holds migration credentials;
// it refuses to serve a schema that differs from its build. Daily backup runs inside the /data service.

let ctx: TestContext;
beforeAll(async () => { ctx = await setupTestApp(); });
afterAll(async () => { await ctx.pool.end(); });

function migrationsCopy(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleetora-migrations-'));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  return dir;
}

describe('release start-up guard', () => {
  it('starts when the schema matches the build and no migration credential is present', async () => {
    expect(await bootProblems({ NODE_ENV: 'production' }, ctx.pool)).toEqual([]);
  });

  it('refuses in production when MIGRATION_DATABASE_URL is on the web service', async () => {
    const p = await bootProblems({ NODE_ENV: 'production', MIGRATION_DATABASE_URL: 'postgres://x' }, ctx.pool);
    expect(p.join(' ')).toMatch(/MIGRATION_DATABASE_URL must not be set/);
    expect(p.join(' ')).not.toContain('postgres://');   // never echoes the value
  });

  it('refuses when a migration of this build is not applied (deploy before the migration job)', async () => {
    const dir = migrationsCopy();
    writeFileSync(path.join(dir, '9999_release_probe.sql'), 'SELECT 1;\n');
    expect((await bootProblems({ NODE_ENV: 'production' }, ctx.pool, dir)).join(' ')).toMatch(/migrations not applied: 9999/);
  });

  it('refuses when an applied migration differs from the build (checksum) or is unknown to it', async () => {
    const dir = migrationsCopy();
    const first = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()[0]!;
    appendFileSync(path.join(dir, first), '\n-- edited after release\n');
    expect((await bootProblems({ NODE_ENV: 'production' }, ctx.pool, dir)).join(' ')).toMatch(/checksum/);
    const fewer = migrationsCopy();
    const last = readdirSync(fewer).filter((f) => f.endsWith('.sql')).sort().at(-1)!;
    const { rmSync } = await import('node:fs'); rmSync(path.join(fewer, last));
    expect((await bootProblems({ NODE_ENV: 'production' }, ctx.pool, fewer)).join(' ')).toMatch(/unknown to this build/);
  });

  it('refuses when schema_migrations cannot be read (empty or unreachable database)', async () => {
    const broken = { query: async () => { throw new Error('relation "schema_migrations" does not exist'); } };
    expect((await bootProblems({ NODE_ENV: 'production' }, broken as never)).join(' ')).toMatch(/run the migration job first/);
  });
});

describe('daily backup inside the /data service', () => {
  // Offsets come from the bundled time zone data (Morocco's offset varies), so assert the LOCAL wall clock.
  const local = (d: Date, tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(d);
  it('computes the next run at the requested local time in Africa/Casablanca, within the next 24 h', () => {
    for (const iso of ['2026-11-30T00:30:00Z', '2026-11-30T03:00:00Z', '2026-07-01T00:30:00Z', '2027-02-20T23:59:00Z']) {
      const now = new Date(iso), next = nextRunAt(now, '02:00', 'Africa/Casablanca');
      expect(local(next, 'Africa/Casablanca')).toBe('02:00');
      expect(next.getTime()).toBeGreaterThan(now.getTime());
      expect(next.getTime() - now.getTime()).toBeLessThanOrEqual(25 * 3_600_000);
    }
    expect(nextRunAt(new Date('2026-12-31T23:30:00Z'), '00:15', 'UTC').toISOString()).toBe('2027-01-01T00:15:00.000Z');
    expect(nextRunAt(new Date('2026-12-31T00:15:00Z'), '00:15', 'UTC').toISOString()).toBe('2027-01-01T00:15:00.000Z');   // strictly after
    expect(() => nextRunAt(new Date(), '25:00', 'UTC')).toThrow(/HH:MM/);
  });

  it('runs once across instances: a second instance does not run while the first holds the lock', async () => {
    let release!: () => void;
    const first = runExclusive(ctx.pool, () => new Promise<number>((r) => { release = () => r(0); }));
    await new Promise((r) => setTimeout(r, 100));
    const second = await runExclusive(ctx.pool, async () => 0);
    expect(second.ran).toBe(false);
    release();
    expect(await first).toEqual({ ran: true, code: 0 });
    expect((await runExclusive(ctx.pool, async () => 3))).toEqual({ ran: true, code: 3 });   // lock released
  });

  it('validates BACKUP_DAILY_AT and BACKUP_TIMEZONE; off when unset', () => {
    const base = { DATABASE_URL: 'postgres://u@localhost/x_test', NODE_ENV: 'test' };
    expect(loadConfig(base).backupDailyAt).toBeUndefined();
    expect(loadConfig({ ...base, BACKUP_DAILY_AT: '02:00' }).backupTimeZone).toBe('Africa/Casablanca');
    expect(() => loadConfig({ ...base, BACKUP_DAILY_AT: '2am' })).toThrow(/BACKUP_DAILY_AT/);
    expect(() => loadConfig({ ...base, BACKUP_DAILY_AT: '02:00', BACKUP_TIMEZONE: 'Mars/Olympus' })).toThrow(/BACKUP_TIMEZONE/);
  });
});

// Release review #42: missed slot, restart, sequential replicas, retry/alert, stop during a run, lock loss, DST.
describe('daily backup reliability', () => {
  const quiet = () => { const errors: string[] = []; return { errors, logger: { info: () => undefined, warn: () => undefined, error: (_o: object, m: string) => errors.push(m) } }; };
  const noTimer = { setTimer: () => ({ unref: () => undefined }), clearTimer: () => undefined };
  // Simulates the backup script: records a run in backup_runs at the scheduler's (fake) time.
  // Records a run exactly as the backup script does: ok = valid local copy; offsite_ok separate (exit 3 if false).
  const recorder = (at: () => Date, ok = true, offsiteOk: boolean | null = true) => async () => {
    await ctx.pool.query('INSERT INTO backup_runs (started_at, ok, encrypted, message, offsite_kind, offsite_ok) VALUES ($1, $2, true, $3, $4, $5)',
      [at(), ok, 'TEST scheduler', offsiteOk === null ? null : 's3', offsiteOk]);
    return !ok ? 2 : offsiteOk === false ? 3 : 0;
  };
  const sched = (now: () => Date, job: () => Promise<number>, extra: Record<string, unknown> = {}) =>
    startBackupScheduler({ db: ctx.pool, at: '02:00', timeZone: 'UTC', ...quiet(), ...noTimer, now, job, ...extra } as never);

  it('catches up after a restart that missed the slot, then never runs twice the same day', async () => {
    let t = new Date('2031-01-05T09:00:00Z'); let runs = 0;
    const job = recorder(() => t); const counted = async () => { runs++; return job(); };
    const a = sched(() => t, counted); await new Promise((r) => setTimeout(r, 300));   // start-up check = catch-up
    expect(runs).toBe(1);
    expect(await a.tick()).toBe('done');
    a.stop();
    const b = sched(() => t, counted); await new Promise((r) => setTimeout(r, 300)); // restart the same day
    expect(runs).toBe(1); b.stop();
    t = new Date('2031-01-06T02:03:00Z');                                           // next day, after the slot
    const c = sched(() => t, counted); await new Promise((r) => setTimeout(r, 300));
    expect(runs).toBe(2); c.stop();
  });

  it('a second instance after a successful run (sequential replicas) does not run again', async () => {
    const t = new Date('2031-02-05T03:00:00Z'); let runs = 0;
    const job = async () => { runs++; return recorder(() => t)(); };
    const a = sched(() => t, job, { }); const b = sched(() => t, job);
    await new Promise((r) => setTimeout(r, 500));
    expect(runs).toBe(1); a.stop(); b.stop();
  });

  it('retries a failed run after the retry delay, at most MAX_ATTEMPTS, then logs one failure alert', async () => {
    let t = new Date('2031-03-05T02:10:00Z'); let runs = 0; const q = quiet();
    const job = async () => { runs++; return recorder(() => t, false)(); };
    const s = startBackupScheduler({ db: ctx.pool, at: '02:00', timeZone: 'UTC', logger: q.logger, ...noTimer, now: () => t, job, retryMinutes: 30 } as never);
    await new Promise((r) => setTimeout(r, 300)); expect(runs).toBe(1);
    t = new Date('2031-03-05T02:20:00Z'); expect(await s.tick()).toBe('waiting'); expect(runs).toBe(1);   // within the retry delay
    t = new Date('2031-03-05T02:45:00Z'); await s.tick(); expect(runs).toBe(2);
    t = new Date('2031-03-05T03:20:00Z'); await s.tick(); expect(runs).toBe(MAX_ATTEMPTS);
    t = new Date('2031-03-05T04:00:00Z'); expect(await s.tick()).toBe('gave-up'); expect(await s.tick()).toBe('gave-up');
    expect(runs).toBe(MAX_ATTEMPTS);
    expect(q.errors.filter((m) => /FAILED after 3 attempts/.test(m))).toHaveLength(1);
    s.stop();
  });

  it('counts a run that could not even start (persisted), so a broken job cannot retry forever', async () => {
    let t = new Date('2031-04-05T02:10:00Z'); let runs = 0;
    const s = sched(() => t, async () => { runs++; throw new Error('spawn failed'); }, { retryMinutes: 0 });
    await new Promise((r) => setTimeout(r, 300));
    for (let i = 0; i < 5; i++) { t = new Date(t.getTime() + 60_000); await s.tick(); }
    expect(runs).toBe(MAX_ATTEMPTS); s.stop();
  });

  it('stop() during a running backup: no re-arm afterwards', async () => {
    const t = new Date('2031-05-05T03:00:00Z'); let release!: () => void; let armed = 0;
    const s = startBackupScheduler({ db: ctx.pool, at: '02:00', timeZone: 'UTC', ...quiet(), now: () => t,
      setTimer: () => { armed++; return { unref: () => undefined }; }, clearTimer: () => undefined,
      job: () => new Promise<number>((r) => { release = () => r(0); }) } as never);
    await new Promise((r) => setTimeout(r, 200));
    s.stop(); release(); await new Promise((r) => setTimeout(r, 200));
    expect(armed).toBe(0);
    expect(await s.tick()).toBe('stopped');
  });

  it('lock loss during a run: another instance may start a second backup (at least once, never zero), no crash', async () => {
    let release!: () => void; let pid = 0;
    const first = runExclusive(ctx.pool, async () => {
      pid = Number((await ctx.pool.query("SELECT pid FROM pg_locks WHERE locktype='advisory' AND objid=72410002 LIMIT 1")).rows[0]?.pid ?? 0);
      await new Promise<void>((r) => { release = r; }); return 0;
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(pid).toBeGreaterThan(0);
    await ctx.pool.query('SELECT pg_terminate_backend($1)', [pid]);   // the lock connection is lost
    await new Promise((r) => setTimeout(r, 200));
    expect((await runExclusive(ctx.pool, async () => 0)).ran).toBe(true);
    release();
    await expect(first).resolves.toMatchObject({ ran: true, code: 0 });
  });

  it('DST: one slot per local day, inside that day, across the spring gap and the autumn fold', () => {
    const tz = 'Europe/Paris', fmt = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    for (const [day, at] of [['2026-03-29', '02:30'], ['2026-10-25', '02:30'], ['2026-10-25', '01:30']] as const) {
      const slot = latestSlotAtOrBefore(new Date(`${day}T23:00:00Z`), at, tz);
      expect(fmt(slot)).toBe(day);
      const next = nextRunAt(slot, at, tz);
      expect(fmt(next) > day).toBe(true);
      expect(next.getTime() - slot.getTime()).toBeGreaterThan(20 * 3_600_000);
    }
  });
});

describe('schema_migrations is read-only for the runtime role', () => {
  it('the migration job grants data access but no write on schema_migrations', async (t) => {
    const can = (await ctx.pool.query<{ ok: boolean }>('SELECT rolsuper OR rolcreaterole AS ok FROM pg_roles WHERE rolname = current_user')).rows[0]!.ok;
    if (!can) { t.skip(); return; }   // CI's service role can create roles; a restricted local role cannot
    const role = `rc_runtime_${Math.random().toString(36).slice(2, 8)}`;
    await ctx.pool.query(`CREATE ROLE ${role} NOLOGIN`);
    const c = await ctx.pool.connect();
    try {
      await applyRuntimeGrants(c, role);
      await c.query('BEGIN'); await c.query(`SET LOCAL ROLE ${role}`);
      expect((await c.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n).toBeGreaterThan(0);
      await c.query('SAVEPOINT s1');
      await expect(c.query(`INSERT INTO schema_migrations (version, name, checksum) VALUES ('9998', 'forged', 'x')`)).rejects.toThrow(/permission denied/);
      await c.query('ROLLBACK TO SAVEPOINT s1');
      await expect(c.query(`UPDATE schema_migrations SET checksum = 'x'`)).rejects.toThrow(/permission denied/);
      await c.query('ROLLBACK TO SAVEPOINT s1');
      await expect(c.query('DELETE FROM schema_migrations')).rejects.toThrow(/permission denied/);
      await c.query('ROLLBACK TO SAVEPOINT s1');
      expect((await c.query('SELECT count(*)::int AS n FROM branches')).rows[0].n).toBeGreaterThanOrEqual(0);   // data access intact
      await c.query('ROLLBACK');
      await expect(applyRuntimeGrants(c, 'bad;role')).rejects.toThrow(/plain lower-case/);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.query(`DROP OWNED BY ${role}`).catch(() => undefined); await c.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
      c.release();
    }
  });
});

// Release review #42-03: R2 failure, success rule, in-lock re-evaluation, persistent attempts, DST window, grants.
describe('daily backup: off-site success rule and persistence', () => {
  const noTimer = { setTimer: () => ({ unref: () => undefined }), clearTimer: () => undefined };
  const quiet = () => { const errors: string[] = []; return { errors, logger: { info: () => undefined, warn: () => undefined, error: (_o: object, m: string) => errors.push(m) } }; };
  const rec = (at: () => Date, ok: boolean, offsiteOk: boolean | null) => async () => {
    await ctx.pool.query('INSERT INTO backup_runs (started_at, ok, encrypted, message, offsite_kind, offsite_ok) VALUES ($1, $2, true, $3, $4, $5)',
      [at(), ok, 'TEST scheduler', offsiteOk === null ? null : 's3', offsiteOk]);
    return !ok ? 2 : offsiteOk === false ? 3 : 0;
  };
  const mk = (now: () => Date, job: () => Promise<number>, extra: Record<string, unknown> = {}) =>
    startBackupScheduler({ db: ctx.pool, at: '02:00', timeZone: 'UTC', ...quiet(), ...noTimer, now, job, retryMinutes: 30, ...extra } as never);
  const settle = () => new Promise((r) => setTimeout(r, 300));

  it('R2 down: ok=true + offsite_ok=false (exit 3) is a FAILURE, retried after the delay; recovers when R2 is back', async () => {
    let t = new Date('2032-01-05T02:05:00Z'); let r2up = false; let runs = 0;
    const job = async () => { runs++; return rec(() => t, true, r2up)(); };
    const s = mk(() => t, job); await settle();
    expect(runs).toBe(1);                                                   // local OK, off-site failed
    expect(await s.tick()).toBe('waiting');                                 // NOT 'done'
    t = new Date('2032-01-05T02:40:00Z'); r2up = true; expect(await s.tick()).toBe('ran'); expect(runs).toBe(2);
    expect(await s.tick()).toBe('done');                                    // now a real success
    s.stop();
  });

  it('R2 down all day: bounded to MAX_ATTEMPTS, then the failure alert', async () => {
    let t = new Date('2032-02-05T02:05:00Z'); let runs = 0; const q = quiet();
    const s = startBackupScheduler({ db: ctx.pool, at: '02:00', timeZone: 'UTC', logger: q.logger, ...noTimer, now: () => t, retryMinutes: 30,
      job: async () => { runs++; return rec(() => t, true, false)(); } } as never);
    await settle();
    for (const hhmm of ['02:40', '03:20', '04:00', '05:00']) { t = new Date(`2032-02-05T${hhmm}:00Z`); await s.tick(); }
    expect(runs).toBe(MAX_ATTEMPTS);
    expect(q.errors.some((m) => /FAILED after 3 attempts/.test(m))).toBe(true);
    s.stop();
  });

  it('without a required off-site copy, a valid encrypted local backup is a success', async () => {
    const t = new Date('2032-03-05T02:05:00Z'); let runs = 0;
    const s = mk(() => t, async () => { runs++; return rec(() => t, true, null)(); }, { offsiteRequired: false }); await settle();
    expect(runs).toBe(1); expect(await s.tick()).toBe('done'); s.stop();
  });

  it('attempts and the retry delay survive a restart (a job that could not start is recorded as a failed run)', async () => {
    let t = new Date('2032-04-05T02:05:00Z'); let runs = 0;
    const broken = async () => { runs++; throw new Error('spawn failed'); };
    const a = mk(() => t, broken); await settle(); a.stop();
    expect(runs).toBe(1);
    const row = (await ctx.pool.query("SELECT ok, message FROM backup_runs WHERE started_at = $1", [t])).rows[0];
    expect(row).toMatchObject({ ok: false }); expect(row.message).toMatch(/failed before recording/);
    t = new Date('2032-04-05T02:10:00Z');
    const b = mk(() => t, broken); await settle();                          // restart within the delay: no new attempt
    expect(runs).toBe(1); expect(await b.tick()).toBe('waiting'); b.stop();
    for (const hhmm of ['02:40', '03:20', '04:00']) {                         // each attempt after a restart
      t = new Date(`2032-04-05T${hhmm}:00Z`); const c = mk(() => t, broken); await settle(); c.stop();
    }
    expect(runs).toBe(MAX_ATTEMPTS);
  });

  it('the decision is re-evaluated inside the lock: a success recorded meanwhile prevents the run', async () => {
    const t = new Date('2032-05-05T02:05:00Z'); let runs = 0; let selects = 0;
    const db = new Proxy(ctx.pool, { get(target, prop) {
      if (prop === 'query') return async (sql: string, params?: unknown[]) => {
        if (/FROM backup_runs WHERE started_at >= \$1 AND started_at < \$2/.test(sql) && /FILTER/.test(sql) && ++selects === 1) {
          const out = await target.query(sql, params);
          await rec(() => t, true, true)();                                   // another instance finishes right now
          return out;
        }
        return target.query(sql, params as never);
      };
      const v = Reflect.get(target, prop); return typeof v === 'function' ? v.bind(target) : v;
    } });
    const s = startBackupScheduler({ db, at: '02:00', timeZone: 'UTC', ...quiet(), ...noTimer, now: () => t, job: async () => { runs++; return 0; } } as never);
    await settle();
    expect(runs).toBe(0); expect(await s.tick()).toBe('done'); s.stop();
  });

  it('DST: the day is slot-to-next-slot (25 h on the autumn change), not a fixed 24 h', async () => {
    // Europe/Paris, slot 03:00: 24 Oct 2026 03:00 CEST (01:00Z) -> next slot 25 Oct 03:00 CET (02:00Z): a 25 h day.
    const slot = latestSlotAtOrBefore(new Date('2026-10-25T01:40:00Z'), '03:00', 'Europe/Paris');
    expect(slot.toISOString()).toBe('2026-10-24T01:00:00.000Z');
    expect(nextRunAt(slot, '03:00', 'Europe/Paris').toISOString()).toBe('2026-10-25T02:00:00.000Z');
    const t = new Date('2026-10-25T01:40:00Z'); let runs = 0;
    await rec(() => new Date('2026-10-25T01:30:00Z'), true, true)();         // 24.5 h after the slot, same local day
    const s = startBackupScheduler({ db: ctx.pool, at: '03:00', timeZone: 'Europe/Paris', ...quiet(), ...noTimer, now: () => t, job: async () => { runs++; return 0; } } as never);
    await settle(); expect(runs).toBe(0); expect(await s.tick()).toBe('done'); s.stop();
  });

  it('grants refuse the migration role itself and elevated roles; they are applied atomically', async (t) => {
    await expect(applyRuntimeGrants(ctx.pool, (await ctx.pool.query('SELECT current_user AS u')).rows[0].u)).rejects.toThrow(/separate, unprivileged role/);
    await expect(applyRuntimeGrants(ctx.pool, 'role_that_does_not_exist')).rejects.toThrow(/does not exist/);
    const can = (await ctx.pool.query<{ ok: boolean }>('SELECT rolsuper OR rolcreaterole AS ok FROM pg_roles WHERE rolname = current_user')).rows[0]!.ok;
    if (!can) { t.skip(); return; }
    const role = `rc_elev_${Math.random().toString(36).slice(2, 8)}`;
    await ctx.pool.query(`CREATE ROLE ${role} NOLOGIN CREATEDB`);
    try { await expect(applyRuntimeGrants(ctx.pool, role)).rejects.toThrow(/unprivileged/); }
    finally { await ctx.pool.query(`DROP ROLE IF EXISTS ${role}`); }
  });
});
