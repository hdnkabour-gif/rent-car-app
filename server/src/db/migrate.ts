import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
// Works from both src/db (tsx) and dist/src/db (compiled build).
export const MIGRATIONS_DIR =
  [path.resolve(here, '../../migrations'), path.resolve(here, '../../../migrations')].find((d) => existsSync(d)) ??
  path.resolve(here, '../../migrations');
const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;
// Arbitrary constant: serialises concurrent migration runs.
const LOCK_KEY = 72_410_001;

export interface MigrationFile {
  version: string;
  name: string;
  checksum: string;
  sql: string;
}

/**
 * A migration must not open or close its own transaction: the runner applies the file and records it in
 * schema_migrations inside ONE transaction. An inner COMMIT would end that transaction early, so a failure
 * while recording would leave the migration half-applied and block every restart (found in PR #3 review).
 */
export function assertNoOwnTransaction(file: string, sql: string): void {
  // Ignore comments and dollar-quoted bodies (PL/pgSQL functions use BEGIN … END; legitimately).
  const code = sql
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, '')
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  if (/^\s*(BEGIN|COMMIT|ROLLBACK|END|START\s+TRANSACTION|ABORT)\s*(TRANSACTION|WORK)?\s*;/im.test(code)) {
    throw new Error(`Migration ${file} contains its own BEGIN/COMMIT; remove it (the runner wraps each migration in a transaction).`);
  }
}

export async function loadMigrations(dir = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const entries = (await readdir(dir)).filter((f) => FILE_PATTERN.test(f)).sort();
  const files: MigrationFile[] = [];
  for (const file of entries) {
    const m = FILE_PATTERN.exec(file)!;
    const sql = await readFile(path.join(dir, file), 'utf8');
    assertNoOwnTransaction(file, sql);
    files.push({
      version: m[1]!,
      name: m[2]!,
      sql,
      checksum: createHash('sha256').update(sql).digest('hex'),
    });
  }
  const versions = new Set(files.map((f) => f.version));
  if (versions.size !== files.length) throw new Error('Duplicate migration version numbers found');
  return files;
}

/**
 * Applies pending forward-only migrations, each in its own transaction.
 * Refuses to run if an already-applied migration file was modified (checksum mismatch).
 */
export async function migrate(pool: pg.Pool, dir = MIGRATIONS_DIR): Promise<string[]> {
  const files = await loadMigrations(dir);
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    text PRIMARY KEY,
        name       text NOT NULL,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations ORDER BY version',
    );
    const done = new Map(rows.map((r) => [r.version, r.checksum]));
    for (const [version] of done) {
      if (!files.some((f) => f.version === version)) {
        throw new Error(`Database has migration ${version} that is missing from ${dir}`);
      }
    }
    for (const file of files) {
      const existing = done.get(file.version);
      if (existing) {
        if (existing !== file.checksum) {
          throw new Error(
            `Migration ${file.version}_${file.name} was modified after being applied. Create a new migration instead.`,
          );
        }
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(file.sql);
        await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [
          file.version,
          file.name,
          file.checksum,
        ]);
        await client.query('COMMIT');
        applied.push(`${file.version}_${file.name}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file.version}_${file.name} failed: ${(err as Error).message}`, { cause: err });
      }
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}

export interface SchemaStatus {
  upToDate: boolean;
  applied: number;
  expected: number;
  latest: string | null;
  missing: string[];
  unexpected: string[];
  checksumMismatches: string[];
  /** True when schema_migrations could not be read (missing table or database unavailable). */
  unreadable: boolean;
}

/**
 * Compares the migrations recorded in the database with the files shipped in this build: every file
 * must be applied, nothing unknown may be applied, and every checksum must match. Read-only.
 */
export async function schemaStatus(db: Pick<pg.Pool, 'query'>, dir = MIGRATIONS_DIR): Promise<SchemaStatus> {
  const files = await loadMigrations(dir);
  const expectedVersions = files.map((f) => f.version);
  const known = new Map(files.map((f) => [f.version, f.checksum]));
  let applied: { version: string; checksum: string }[];
  try {
    applied = (await db.query<{ version: string; checksum: string }>('SELECT version, checksum FROM schema_migrations ORDER BY version')).rows;
  } catch {
    return { upToDate: false, applied: 0, expected: files.length, latest: null, missing: expectedVersions, unexpected: [], checksumMismatches: [], unreadable: true };
  }
  const installed = new Set(applied.map((row) => row.version));
  const missing = expectedVersions.filter((version) => !installed.has(version));
  const unexpected = applied.filter((row) => !known.has(row.version)).map((row) => row.version);
  const checksumMismatches = applied.filter((row) => known.has(row.version) && known.get(row.version) !== row.checksum).map((row) => row.version);
  return {
    upToDate: missing.length === 0 && unexpected.length === 0 && checksumMismatches.length === 0,
    applied: applied.length, expected: files.length, latest: applied.at(-1)?.version ?? null,
    missing, unexpected, checksumMismatches, unreadable: false,
  };
}

/**
 * Run by the migration job (owner role) after migrating, when RUNTIME_DB_ROLE is set: the runtime role gets
 * data access on every table and sequence (including tables created by later migrations), and is READ-ONLY on
 * schema_migrations, so it can verify the schema at start-up but never forge or erase migration history.
 * Append-only ledgers (payments, audit_logs, …) stay protected by their owner-owned triggers, which the
 * runtime role cannot drop because it owns nothing.
 */
export async function applyRuntimeGrants(pool: pg.Pool | pg.PoolClient, role: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error('RUNTIME_DB_ROLE must be a plain lower-case role name');
  // One transaction: either every grant/revoke applies, or none does.
  // A Pool gets a dedicated client for the transaction; a client passed in is used as is.
  const client = 'totalCount' in pool ? await (pool as pg.Pool).connect() : null;
  const q: pg.Pool | pg.PoolClient = client ?? pool;
  try {
    await q.query('BEGIN');
    const r = (await q.query<{ ok: boolean; owner: boolean; super: boolean; createrole: boolean; createdb: boolean; bypassrls: boolean; me: boolean }>(
      `SELECT true AS ok, r.rolname = current_user AS me, r.rolsuper AS super, r.rolcreaterole AS createrole, r.rolcreatedb AS createdb,
              r.rolbypassrls AS bypassrls,
              EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                       WHERE n.nspname = 'public' AND pg_get_userbyid(c.relowner) = r.rolname) AS owner
         FROM pg_roles r WHERE r.rolname = $1`, [role])).rows[0];
    if (!r) throw new Error('RUNTIME_DB_ROLE does not exist');
    if (r.me || r.owner || r.super || r.createrole || r.createdb || r.bypassrls) {
      throw new Error('RUNTIME_DB_ROLE must be a separate, unprivileged role: not the migration role, not an owner of tables, no superuser/CREATEROLE/CREATEDB/BYPASSRLS');
    }
    const id = `"${role}"`;
    await q.query(`GRANT USAGE ON SCHEMA public TO ${id}`);
    await q.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${id}`);
    await q.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${id}`);
    await q.query(`REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON schema_migrations FROM ${id}`);
    await q.query(`GRANT SELECT ON schema_migrations TO ${id}`);
    await q.query('COMMIT');
  } catch (err) {
    await q.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally { client?.release(); }
}
