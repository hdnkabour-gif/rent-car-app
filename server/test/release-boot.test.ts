import { cpSync, mkdtempSync, writeFileSync, readdirSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootProblems } from '../src/boot.js';
import { MIGRATIONS_DIR } from '../src/db/migrate.js';
import { nextRunAt, runExclusive, startBackupScheduler } from '../src/backup/scheduler.js';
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

  it('arms for the next local time and can be stopped', () => {
    const logs: string[] = [];
    const logger = { info: (_o: object, m: string) => logs.push(m), warn: () => undefined, error: () => undefined };
    const s = startBackupScheduler({ db: ctx.pool, at: '02:00', timeZone: 'Africa/Casablanca', logger, now: () => new Date('2026-11-30T00:30:00Z'), job: async () => 0 });
    expect(local(s.next(), 'Africa/Casablanca')).toBe('02:00');
    expect(logs).toContain('Daily backup scheduled');
    s.stop();
  });

  it('validates BACKUP_DAILY_AT and BACKUP_TIMEZONE; off when unset', () => {
    const base = { DATABASE_URL: 'postgres://u@localhost/x_test', NODE_ENV: 'test' };
    expect(loadConfig(base).backupDailyAt).toBeUndefined();
    expect(loadConfig({ ...base, BACKUP_DAILY_AT: '02:00' }).backupTimeZone).toBe('Africa/Casablanca');
    expect(() => loadConfig({ ...base, BACKUP_DAILY_AT: '2am' })).toThrow(/BACKUP_DAILY_AT/);
    expect(() => loadConfig({ ...base, BACKUP_DAILY_AT: '02:00', BACKUP_TIMEZONE: 'Mars/Olympus' })).toThrow(/BACKUP_TIMEZONE/);
  });
});
