import { createRunDatabase, dropRunDatabase, runDatabaseUrl } from '../src/db/target-guard.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, copyFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, migrate } from '../src/db/migrate.js';
import { createApp } from '../src/app.js';
import { createBackup, restoreBackup, verifyBackup, checkStoredFiles } from '../src/backup/backup.js';
import { createUser, CSRF, loginAgent, testConfig, TEST_STORAGE_DIR } from './helpers.js';

// Isolated database created by global setup, never a client archive or production database.
describe('RC17 historical upgrade and restore compatibility',()=>{
  it('upgrades 0020 without changing old closures, restores encrypted cash state and private files',async()=>{
    const maintenance=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:1});
    const RUN_DB=await createRunDatabase(maintenance);
    const RUN_DB_URL=runDatabaseUrl(process.env.TEST_DATABASE_URL!,RUN_DB);
    const pool=new pg.Pool({connectionString:RUN_DB_URL,max:5});
    const root=await mkdtemp(path.join(tmpdir(),'fleetora-cash-upgrade-'));
    const legacy=path.join(root,'legacy');
    const restoredName=RUN_DB.replace(/_test$/,'_cash_restore_test');
    const role=RUN_DB.replace(/_test$/,'_cash_reader');
    const url=new URL(process.env.TEST_DATABASE_URL!);url.pathname='/'+restoredName;
    const {mkdir}=await import('node:fs/promises');
    await mkdir(legacy);
    let roleCreated=false;
    try {
      // The global setup supplies a fresh empty DB for this targeted file.
      expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS r")).rows[0].r).toBeNull();
      for(const name of await readdir(MIGRATIONS_DIR))if(/^00(0[1-9]|1[0-9]|20)_.*\.sql$/.test(name))await copyFile(path.join(MIGRATIONS_DIR,name),path.join(legacy,name));
      expect((await migrate(pool,legacy)).at(-1)).toBe('0020_rental_refunds');
      const m=await createUser(pool,{email:'upgrade@example.test',role:'manager'});
      const branch=(await pool.query("INSERT INTO branches(code,name,city) VALUES('OLD','TEST branch','Casablanca') RETURNING id")).rows[0].id;
      const yesterday=(await pool.query("SELECT ((now() AT TIME ZONE 'Africa/Casablanca')::date-1)::text AS d")).rows[0].d;
      const today=(await pool.query("SELECT (now() AT TIME ZONE 'Africa/Casablanca')::date::text AS d")).rows[0].d;
      const old=(await pool.query("INSERT INTO cash_closings(branch_id,business_date,expected_cash_cents,counted_cash_cents,difference_cents,totals,closed_by) VALUES($1,$2,50000,50000,0,'{}',$3) RETURNING to_jsonb(cash_closings) AS row",[branch,yesterday,m.id])).rows[0].row;
      expect(await migrate(pool)).toEqual(['0021_cash_openings','0022_cash_continuity','0023_payment_operations', '0024_expense_operations', '0025_maintenance_operations', '0026_cash_ledger_lock', '0027_cash_recounts']);
      expect(await migrate(pool)).toEqual([]);
      const previous=(await pool.query("SELECT to_jsonb(c)-'opening_cash_cents'-'balance_known'-'supersedes_id'-'ledger_revision' AS row,opening_cash_cents,balance_known FROM cash_closings c WHERE id=$1",[old.id])).rows[0];
      expect(previous).toEqual({row:old,opening_cash_cents:null,balance_known:null});
      const app=createApp({config:testConfig({DATABASE_URL:RUN_DB_URL}),db:pool,logger:pino({level:'silent'})});
      const agent=await loginAgent(app,m.email,m.password);
      const endpoint='/api/cash/day?branchId='+branch;
      expect((await agent.get(endpoint).expect(200)).body).toMatchObject({balanceKnown:false,openingCashCents:null});
      await agent.post('/api/cash/open').set(CSRF).send({branchId:branch,date:today,amountCents:20000,reason:'TEST opening after upgrade'}).expect(201);
      await agent.put('/api/cash/review-settings').set(CSRF).send({branchId:branch,cadence:'weekly'}).expect(200);
      await agent.post('/api/cash/adjustments').set(CSRF).send({id:'11111111-1111-4111-8111-111111111111',branchId:branch,kind:'deposit',signedCents:10000,reason:'TEST extra cash'}).expect(201);
      await agent.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({branchId:branch,category:'parking',amountCents:5000,method:'cash'}).expect(201);
      const before=(await agent.get(endpoint).expect(200)).body;
      expect(before).toMatchObject({openingCashCents:20000,expectedCashCents:25000,netCashMovementCents:-5000,netAdjustmentsCents:10000,review:{cadence:'weekly'}});
      await agent.post('/api/cash/close').set(CSRF).send({branchId:branch,date:today,countedCashCents:25000}).expect(201);
      const rootCount=(await agent.get(endpoint).expect(200)).body;
      const recount={branchId:branch,date:today,countedCashCents:25000,notes:'TEST verified second count',supersedesId:rootCount.review.lastCount.id,operationId:randomUUID(),observedRevision:rootCount.ledgerRevision};
      await agent.post('/api/cash/close').set(CSRF).send(recount).expect(201);
      const customer=(await agent.post('/api/customers').set(CSRF).send({fullName:'TEST Upgrade Client',phone:'0600000001'}).expect(201)).body.customer.id;
      const pdf=Buffer.from('%PDF-1.4\n% synthetic private document\n');
      await agent.post('/api/customers/'+customer+'/documents?kind=passport').set(CSRF).set('Content-Type','application/pdf').send(pdf).expect(201);
      // Demonstrate the new objects' least-privilege grant set on a non-owner, non-superuser role.
      // This is not a claim about live Railway grants.
      await pool.query('CREATE ROLE "'+role+'" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE');
      roleCreated=true;
      await pool.query('GRANT USAGE ON SCHEMA public TO "'+role+'"');
      await pool.query('GRANT SELECT, INSERT ON cash_openings,cash_review_settings,cash_adjustments TO "'+role+'"');
      await pool.query('GRANT USAGE ON SEQUENCE cash_review_settings_id_seq TO "'+role+'"');
      const restricted=await pool.connect();
      try {
        await restricted.query('SET ROLE "'+role+'"');
        expect((await restricted.query('SELECT count(*)::int AS n FROM cash_openings')).rows[0].n).toBe(1);
        await restricted.query("INSERT INTO cash_review_settings(branch_id,cadence,changed_by) VALUES($1,'manual',$2)",[branch,m.id]);
        await expect(restricted.query("UPDATE cash_review_settings SET cadence='daily'")).rejects.toThrow(/permission denied/);
        await expect(restricted.query('DELETE FROM cash_adjustments')).rejects.toThrow(/permission denied/);
      }finally{await restricted.query('RESET ROLE');restricted.release();}
      const passphrase='synthetic-cash-upgrade-test-only';
      const saved=await createBackup({databaseUrl:RUN_DB_URL,storageDir:TEST_STORAGE_DIR,backupRoot:path.join(root,'backups'),passphrase});
      expect(saved.manifest.problems).toEqual([]);
      expect(saved.manifest.migrations.at(-1)).toBe('0027_cash_recounts');
      expect(saved.manifest.tables).toMatchObject({cash_openings:1,cash_review_settings:2,cash_adjustments:1,cash_closings:3});
      expect(saved.manifest.files).toHaveLength(1);
      expect((await verifyBackup(saved.dir,passphrase)).problems).toEqual([]);
      await maintenance.query('CREATE DATABASE "'+restoredName+'"');
      const storage=path.join(root,'restored-files');await mkdir(storage);
      expect((await restoreBackup({dir:saved.dir,databaseUrl:url.toString(),storageDir:storage,passphrase})).problems).toEqual([]);
      const restored=new pg.Pool({connectionString:url.toString(),max:5});
      try {
        const restoredApp=createApp({config:testConfig({DATABASE_URL:url.toString(),STORAGE_DIR:storage}),db:restored,logger:pino({level:'silent'})});
        const restoredAgent=await loginAgent(restoredApp,m.email,m.password);
        const day=(await restoredAgent.get(endpoint).expect(200)).body;
        expect(day).toMatchObject({openingCashCents:20000,expectedCashCents:25000,netCashMovementCents:-5000,netAdjustmentsCents:10000,review:{cadence:'manual'}});
        expect(day.review.lastCount).toMatchObject({id:recount.operationId,supersedesId:recount.supersedesId,countedCashCents:25000});
        expect(day.ledgerRevision).toBe(recount.observedRevision);
        await restoredAgent.post('/api/cash/close').set(CSRF).send(recount).expect(200);
        await restoredAgent.post('/api/cash/close').set(CSRF).send({...recount,operationId:randomUUID()}).expect(409);
        expect((await restoredAgent.get('/api/cash/closings?branchId='+branch).expect(200)).body.items).toHaveLength(3);
        expect(await checkStoredFiles(restored,storage)).toEqual([]);
        expect((await restored.query("SELECT to_jsonb(c)-'opening_cash_cents'-'balance_known'-'supersedes_id'-'ledger_revision' AS row FROM cash_closings c WHERE id=$1",[old.id])).rows[0].row).toEqual(old);
        await expect(restored.query('DELETE FROM cash_adjustments')).rejects.toThrow(/append-only/);
      }finally{await restored.end();}
    }finally{
      await maintenance.query('DROP DATABASE IF EXISTS "'+restoredName+'" WITH (FORCE)');
      if(roleCreated){await pool.query('DROP OWNED BY "'+role+'"');await pool.query('DROP ROLE "'+role+'"');}
      await pool.end();await dropRunDatabase(maintenance,RUN_DB);await maintenance.end();await rm(root,{recursive:true,force:true});
    }
  },60000);
});
