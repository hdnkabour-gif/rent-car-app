import type pg from 'pg';
import { schemaStatus } from './db/migrate.js';

/**
 * Release start-up guard (pre-activation review 2026-11-30). The web process never migrates and never
 * holds migration credentials: migrations run in a separate job with MIGRATION_DATABASE_URL (owner role),
 * the web service only has DATABASE_URL (runtime role, data only). At start-up, fail closed when:
 *  - in production, MIGRATION_DATABASE_URL is present in the web service's environment;
 *  - the database schema does not match this build (a migration missing or unknown, or a checksum differs).
 * Returns the problems (empty = safe to serve). Never includes values or connection strings.
 */
export async function bootProblems(env: NodeJS.ProcessEnv, db: Pick<pg.Pool, 'query'>, migrationsDir?: string): Promise<string[]> {
  const problems: string[] = [];
  if (env.NODE_ENV === 'production' && env.MIGRATION_DATABASE_URL) {
    problems.push('MIGRATION_DATABASE_URL must not be set on the web service: run migrations in the separate migration job.');
  }
  const s = await schemaStatus(db, migrationsDir);
  if (s.unreadable) problems.push('schema_migrations cannot be read: run the migration job first (or check the database connection).');
  else if (!s.upToDate) {
    if (s.missing.length) problems.push(`migrations not applied: ${s.missing.join(', ')} (run the migration job).`);
    if (s.unexpected.length) problems.push(`database has migrations unknown to this build: ${s.unexpected.join(', ')} (wrong version deployed?).`);
    if (s.checksumMismatches.length) problems.push(`applied migrations differ from this build (checksum): ${s.checksumMismatches.join(', ')}.`);
  }
  return problems;
}
