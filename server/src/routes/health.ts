import { Router } from 'express';
import { checkDatabase, type Db } from '../db/pool.js';
import { schemaStatus } from '../db/migrate.js';
import type { AppConfig } from '../config.js';
import { checkStorageWritable } from '../storage/health.js';

/**
 * Liveness/readiness probes. Unauthenticated, so they reveal nothing beyond up/down status.
 */
export function healthRouter(db: Db, config: AppConfig): Router {
  const r = Router();
  // Bound disk I/O from this public readiness endpoint. No paths or configuration values.
  let probe: Promise<boolean> | undefined;
  let nextProbeAt = 0;
  r.get('/storage', async (_req, res) => {
    if (!probe || Date.now() >= nextProbeAt) {
      nextProbeAt = Date.now() + 30_000;
      probe = config.storageDirIsDefault ? Promise.resolve(false) : checkStorageWritable(config.storageDir);
    }
    const ok = await probe;
    res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'unavailable' });
  });
  r.get('/', (_req, res) => {
    res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
  });
  r.get('/db', async (_req, res) => {
    const result = await checkDatabase(db);
    res.status(result.ok ? 200 : 503).json({ status: result.ok ? 'ok' : 'unavailable', latencyMs: result.latencyMs });
  });
  /** Schema health compares migration versions AND checksums; no SQL or file paths are exposed. */
  r.get('/schema', async (_req, res) => {
    const { unreadable: _u, ...status } = await schemaStatus(db);
    res.status(status.upToDate ? 200 : 503).json(status);
  });

  return r;
}
