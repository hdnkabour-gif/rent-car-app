import { createRunDatabase, dropRunDatabase, runDatabaseUrl } from '../src/db/target-guard.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, copyFile, readdir, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pino } from 'pino';
import { expect, it } from 'vitest';
import { MIGRATIONS_DIR, migrate, applyRuntimeGrants } from '../src/db/migrate.js';
import { createApp } from '../src/app.js';
import { createBackup, restoreBackup, verifyBackup } from '../src/backup/backup.js';
import { createUser, CSRF, loginAgent, testConfig, TEST_STORAGE_DIR } from './helpers.js';

// Real migration, encrypted archive and restore; all data is synthetic and local to this run.
it('maintenance upgrade from 0024 preserves historic records and replays after encrypted recovery', async () => {
  const maintenance=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:1});
    const RUN_DB=await createRunDatabase(maintenance);
    const RUN_DB_URL=runDatabaseUrl(process.env.TEST_DATABASE_URL!,RUN_DB);
    const pool=new pg.Pool({connectionString:RUN_DB_URL,max:5});
  const root=await mkdtemp(path.join(tmpdir(),'fleetora-rc10-upgrade-'));
  const legacy=path.join(root,'legacy');
  const target=RUN_DB.replace(/_test$/,'_mt_restore_test');
  const role=RUN_DB.replace(/_test$/,'_mt_runtime');
  const url=new URL(process.env.TEST_DATABASE_URL!);url.pathname='/'+target;
  let roleCreated=false;
  try {
    expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS r")).rows[0].r).toBeNull();
    await mkdir(legacy);
    for(const name of await readdir(MIGRATIONS_DIR))if(/^00(0[1-9]|1[0-9]|2[0-4])_.*\.sql$/.test(name))await copyFile(path.join(MIGRATIONS_DIR,name),path.join(legacy,name));
    expect((await migrate(pool,legacy)).at(-1)).toBe('0024_expense_operations');
    const m=await createUser(pool,{email:'maintenance-upgrade@example.test',role:'manager'});
    const id=async(sql:string,params:unknown[]=[]) => (await pool.query(sql,params)).rows[0].id as string;
    const b=await id("INSERT INTO branches(code,name,city) VALUES('OLD','TEST branch','Casablanca') RETURNING id");
    await id("INSERT INTO customers(full_name,phone,phone_key,created_by) VALUES('TEST Client','0600000001','212600000001',$1) RETURNING id",[m.id]);
    const v=await id("INSERT INTO vehicles(branch_id,plate,plate_key,make,model,fuel_type,transmission,mileage_km,created_by) VALUES($1,'99991-أ-1','99991A1','Dacia','Logan','diesel','manual',1000,$2) RETURNING id",[b,m.id]);
    const oldExpense=(await pool.query("INSERT INTO expenses(branch_id,vehicle_id,category,amount_cents,method,spent_on,created_by) VALUES($1,$2,'maintenance',5000,'cash',CURRENT_DATE,$3) RETURNING id",[b,v,m.id])).rows[0].id;
    const oldRecord=(await pool.query("INSERT INTO maintenance_records(vehicle_id,item,done_on,km,cost_cents,expense_id,created_by) VALUES($1,'brakes',CURRENT_DATE,1000,5000,$2,$3) RETURNING to_jsonb(maintenance_records) AS row",[v,oldExpense,m.id])).rows[0].row;
    expect(await migrate(pool)).toEqual(['0025_maintenance_operations', '0026_cash_ledger_lock', '0027_cash_recounts']);
    expect(await migrate(pool)).toEqual([]);
    expect((await pool.query("SELECT to_jsonb(r)-'operation_id'-'operation_hash'-'operation_branch_id' AS row,operation_id,operation_hash,operation_branch_id FROM maintenance_records r WHERE id=$1",[oldRecord.id])).rows[0]).toEqual({row:oldRecord,operation_id:null,operation_hash:null,operation_branch_id:null});
    const app=createApp({config:testConfig({DATABASE_URL:RUN_DB_URL}),db:pool,logger:pino({level:'silent'})});
    const agent=await loginAgent(app,m.email,m.password);
    const endpoint='/api/maintenance/vehicles/'+v+'/records',key=randomUUID();
    const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Casablanca'}).format(new Date());
    const body={item:'oil_change',doneOn:today,km:1500,costCents:10000,paidWith:'cash'};
    const first=(await agent.post(endpoint).set(CSRF).set('Idempotency-Key',key).send(body).expect(201)).body;
    await pool.query('CREATE ROLE "'+role+'" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS');roleCreated=true;
    await applyRuntimeGrants(pool,role);
    const restricted=await pool.connect();
    try{
      await restricted.query('SET ROLE "'+role+'"');
      const op=(await restricted.query('SELECT operation_id,operation_hash,operation_branch_id FROM maintenance_records WHERE id=$1',[first.id])).rows[0];
      expect(op.operation_id).toBe(key);expect(op.operation_branch_id).toBe(b);
      await expect(restricted.query("INSERT INTO maintenance_records(vehicle_id,item,done_on,km,created_by,operation_id,operation_hash,operation_branch_id) VALUES($1,'brakes',CURRENT_DATE,1500,$2,$3,$4,$5)",[v,m.id,key,op.operation_hash,b])).rejects.toMatchObject({code:'23505'});
      await expect(restricted.query('UPDATE maintenance_records SET operation_id=NULL WHERE id=$1',[first.id])).rejects.toThrow(/append-only/);
    }finally{await restricted.query('RESET ROLE');restricted.release();}
    const passphrase='synthetic-maintenance-upgrade-test-only';
    const saved=await createBackup({databaseUrl:RUN_DB_URL,storageDir:TEST_STORAGE_DIR,backupRoot:path.join(root,'backups'),passphrase});
    expect(saved.manifest.problems).toEqual([]);
    expect(saved.manifest.migrations.at(-1)).toBe('0027_cash_recounts');
    expect(saved.manifest.tables.maintenance_records).toBe(2);
    expect(saved.manifest.tables.expenses).toBe(2);
    expect((await verifyBackup(saved.dir,passphrase)).problems).toEqual([]);
    await maintenance.query('CREATE DATABASE "'+target+'"');
    const storage=path.join(root,'restored-files');await mkdir(storage);
    expect((await restoreBackup({dir:saved.dir,databaseUrl:url.toString(),storageDir:storage,passphrase})).problems).toEqual([]);
    const restored=new pg.Pool({connectionString:url.toString(),max:5});
    try{
      const restoredApp=createApp({config:testConfig({DATABASE_URL:url.toString(),STORAGE_DIR:storage}),db:restored,logger:pino({level:'silent'})});
      const retryAgent=await loginAgent(restoredApp,m.email,m.password);
      const retry=(await retryAgent.post(endpoint).set(CSRF).set('Idempotency-Key',key).send(body).expect(200)).body;
      expect(retry).toMatchObject({id:first.id,expenseId:first.expenseId,replayed:true});
      expect((await restored.query('SELECT count(*)::int n FROM maintenance_records')).rows[0]).toEqual({n:2});
      expect((await restored.query('SELECT count(*)::int n,sum(amount_cents)::int amount FROM expenses')).rows[0]).toEqual({n:2,amount:15000});
      expect((await restored.query("SELECT to_jsonb(r)-'operation_id'-'operation_hash'-'operation_branch_id' AS row FROM maintenance_records r WHERE id=$1",[oldRecord.id])).rows[0].row).toEqual(oldRecord);
      console.warn(JSON.stringify({test:'maintenance-upgrade-restore',historicRowsPreserved:1,maintenanceRows:2,expenseRows:2,expensesCents:15000,replayAfterRestore:200,runtimeUniqueGuard:true}));
    }finally{await restored.end();}
  }finally{
    await maintenance.query('DROP DATABASE IF EXISTS "'+target+'" WITH (FORCE)');
    if(roleCreated){await pool.query('DROP OWNED BY "'+role+'"');await pool.query('DROP ROLE "'+role+'"');}
    await pool.end();await dropRunDatabase(maintenance,RUN_DB);await maintenance.end();await rm(root,{recursive:true,force:true});
  }
},60000);
