// Read-only pre-onboarding inventory; no customer data, credentials or file contents in output.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { schemaStatus } from '../server/dist/src/db/migrate.js';

const reference = new Set([
  'schema_migrations','roles','permissions','role_permissions','company_settings','contract_templates',
  'vehicle_status_transitions',
  'vehicle_catalog_brands','vehicle_catalog_models','vehicle_catalog_generations','vehicle_catalog_engines',
  'vehicle_catalog_tire_sizes','vehicle_catalog_tire_fitments','vehicle_catalog_oil_fitments',
  'vehicle_catalog_market_priority','vehicle_catalog_status_reference','vehicle_catalog_oil_brands',
  'vehicle_catalog_sources','vehicle_catalog_maintenance','vehicle_catalog_oil_products',
  'vehicle_catalog_tire_brands','vehicle_catalog_tire_models'
]);
const safeId = s => '"' + s.replaceAll('"','""') + '"';
async function inspect(url, target) {
  const pool = new pg.Pool({connectionString:url,max:1,connectionTimeoutMillis:5000});
  const c=await pool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await c.query("SET LOCAL statement_timeout='10s'");
    const {rows:[identity]}=await c.query('SELECT current_database() AS name');
    assert.equal(identity.name,target,'Explicit target database mismatch');
    const schema=await schemaStatus(c);
    assert.ok(schema.upToDate,'Migration version or checksum mismatch');
    const {rows:tables}=await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name");
    const counts={};
    for(const {table_name:t} of tables) {
      const {rows:[row]}=await c.query('SELECT count(*)::text AS n FROM public.'+safeId(t));
      counts[t]=Number(row.n);
      assert.ok(Number.isSafeInteger(counts[t]),'Invalid row count');
    }
    for(const t of ['users','vehicles','customers','reservations','contracts','payments','stored_files','schema_migrations']) assert.ok(Object.hasOwn(counts,t),'Missing required table '+t);
    const residual=Object.keys(counts).filter(t=>!reference.has(t)&&counts[t]!==0);
    return {schemaLatest:schema.latest,counts,residual};
  } finally {
    await c.query('ROLLBACK').catch(()=>{});
    c.release();await pool.end();
  }
}
const mode=process.argv[2];
try {
  const url=process.env.DATABASE_URL,target=process.env.FLEETORA_CLEAN_TARGET;
  assert.ok(url&&target,'DATABASE_URL and FLEETORA_CLEAN_TARGET must be set via approved environment');
  const report=await inspect(url,target);
  if(mode==='--capture-ci-baseline') {
    assert.equal(process.env.CI,'true');
    assert.equal(url,'postgres://fleetora_ci@localhost:5432/fleetora_ci_dev');
    assert.equal(target,'fleetora_ci_dev');
    assert.ok(report.residual.length===0,'Unexpected non-reference rows: '+report.residual.join(', '));
    const file=process.argv[3];assert.ok(file,'Baseline output path required');
    writeFileSync(file,JSON.stringify(report,null,2)+'\n',{mode:0o600});
  } else if(mode==='--compare-baseline') {
    const baseline=JSON.parse(readFileSync(process.argv[3],'utf8'));
    assert.equal(report.schemaLatest,baseline.schemaLatest,'Schema version mismatch');
    assert.ok(report.residual.length===0,'Non-reference rows remain: '+report.residual.join(', '));
    assert.deepEqual(report.counts,baseline.counts,'Fresh baseline count mismatch');
  } else throw new Error('Choose --capture-ci-baseline or --compare-baseline');
  console.log(JSON.stringify({status:'PASS',scope:'pre-account read-only database counts',...report}));
} catch(err) {
  // Do not serialize stack, connection string, row content or arbitrary database error details.
  console.error(JSON.stringify({status:'FAIL',scope:'pre-account clean audit',reason:err?.code==='ERR_ASSERTION'?String(err.message).split('\n')[0]:'Database or baseline unavailable'}));
  process.exitCode=1;
}
