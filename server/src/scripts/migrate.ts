import { createPool } from '../db/pool.js';
import { applyRuntimeGrants, migrate } from '../db/migrate.js';

// The migration job runs with the OWNER role (MIGRATION_DATABASE_URL); the web service never has it.
const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error('MIGRATION_DATABASE_URL (or DATABASE_URL) is not set (see server/.env.example)');
  process.exit(1);
}
process.stdout.write(`Migrating with ${process.env.MIGRATION_DATABASE_URL ? 'MIGRATION_DATABASE_URL' : 'DATABASE_URL'}\n`);
const pool = createPool(url);
try {
  const applied = await migrate(pool);
  process.stdout.write(applied.length ? `Applied: ${applied.join(', ')}\n` : 'Database is up to date\n');
  if (process.env.RUNTIME_DB_ROLE) {
    await applyRuntimeGrants(pool, process.env.RUNTIME_DB_ROLE);
    process.stdout.write('Runtime role grants applied (schema_migrations read-only)\n');
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
