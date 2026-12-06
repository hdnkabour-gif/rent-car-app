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
it('RC10 and expense upgrade preserve historical ledgers and refuse duplicate money after encrypted recovery', async () => {
  const maintenance=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:1});
    const RUN_DB=await createRunDatabase(maintenance);
    const RUN_DB_URL=runDatabaseUrl(process.env.TEST_DATABASE_URL!,RUN_DB);
    const pool=new pg.Pool({connectionString:RUN_DB_URL,max:5});
  const root=await mkdtemp(path.join(tmpdir(),'fleetora-rc10-upgrade-'));
  const legacy=path.join(root,'legacy');
  const target=RUN_DB.replace(/_test$/,'_receipt_restore_test');
  const role=RUN_DB.replace(/_test$/,'_receipt_runtime');
  const url=new URL(process.env.TEST_DATABASE_URL!);url.pathname='/'+target;
  let roleCreated=false;
  try {
    expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS r")).rows[0].r).toBeNull();
    await mkdir(legacy);
    for(const name of await readdir(MIGRATIONS_DIR))if(/^00(0[1-9]|1[0-9]|2[0-2])_.*\.sql$/.test(name))await copyFile(path.join(MIGRATIONS_DIR,name),path.join(legacy,name));
    expect((await migrate(pool,legacy)).at(-1)).toBe('0022_cash_continuity');
    const m=await createUser(pool,{email:'receipt-upgrade@example.test',role:'manager'});
    const id=async(sql:string,params:unknown[]=[]) => (await pool.query(sql,params)).rows[0].id as string;
    const b=await id("INSERT INTO branches(code,name,city) VALUES('OLD','TEST branch','Casablanca') RETURNING id");
    const c=await id("INSERT INTO customers(full_name,phone,phone_key,created_by) VALUES('TEST Client','0600000001','212600000001',$1) RETURNING id",[m.id]);
    const v=await id("INSERT INTO vehicles(branch_id,plate,plate_key,make,model,fuel_type,transmission,mileage_km,created_by) VALUES($1,'99991-أ-1','99991A1','Dacia','Logan','diesel','manual',1000,$2) RETURNING id",[b,m.id]);
    const r=await id("INSERT INTO reservations(branch_id,return_branch_id,customer_id,vehicle_id,start_at,end_at,days,list_daily_cents,daily_cents,total_cents,deposit_cents,created_by) VALUES($1,$1,$2,$3,now(),now()+interval '3 days',3,30000,30000,90000,0,$4) RETURNING id",[b,c,v,m.id]);
    const t=await id("SELECT id FROM contract_templates ORDER BY version LIMIT 1");
    const k=await id("INSERT INTO contracts(reservation_id,customer_id,vehicle_id,branch_id,return_branch_id,template_id,out_at,planned_end_at,km_out,fuel_out,out_by,daily_cents,days,total_cents,deposit_cents,snapshot) VALUES($1,$2,$3,$4,$4,$5,now(),now()+interval '3 days',1000,8,$6,30000,3,90000,0,'{}') RETURNING id",[r,c,v,b,t,m.id]);
    const old=(await pool.query("INSERT INTO payments(contract_id,branch_id,kind,method,amount_cents,reference,created_by) VALUES($1,$2,'rental','cash',20000,'TEST old receipt',$3) RETURNING to_jsonb(payments) AS row",[k,b,m.id])).rows[0].row;
    const oldExpense=(await pool.query("INSERT INTO expenses(branch_id,category,amount_cents,method,spent_on,created_by) VALUES($1,'parking',5000,'cash',CURRENT_DATE,$2) RETURNING to_jsonb(expenses) AS row",[b,m.id])).rows[0].row;
    expect(await migrate(pool)).toEqual(['0023_payment_operations', '0024_expense_operations', '0025_maintenance_operations', '0026_cash_ledger_lock', '0027_cash_recounts']);
    expect((await pool.query("SELECT to_jsonb(e)-'operation_id'-'operation_hash' AS row,operation_id,operation_hash FROM expenses e WHERE id=$1",[oldExpense.id])).rows[0]).toEqual({row:oldExpense,operation_id:null,operation_hash:null});
    expect(await migrate(pool)).toEqual([]);
    expect((await pool.query("SELECT to_jsonb(p)-'operation_id' AS row,operation_id FROM payments p WHERE id=$1",[old.id])).rows[0]).toEqual({row:old,operation_id:null});
    const app=createApp({config:testConfig({DATABASE_URL:RUN_DB_URL}),db:pool,logger:pino({level:'silent'})});
    const agent=await loginAgent(app,m.email,m.password);
    const endpoint='/api/contracts/'+k+'/payments', key=randomUUID();
    const body={kind:'rental',method:'cash',amountCents:30000,reference:'TEST new receipt'};
    const first=(await agent.post(endpoint).set(CSRF).set('Idempotency-Key',key).send(body).expect(201)).body;
    expect(first.balances.paidCents).toBe(50000);
    const expKey=randomUUID(), expBody={branchId:b,category:'fuel',amountCents:10000,method:'cash',supplier:'TEST expense'};
    const expense=(await agent.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',expKey).send(expBody).expect(201)).body;
    await pool.query('CREATE ROLE "'+role+'" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS');roleCreated=true;
    await applyRuntimeGrants(pool,role);
    const restricted=await pool.connect();
    try{
      await restricted.query('SET ROLE "'+role+'"');
      expect((await restricted.query('SELECT operation_id FROM payments WHERE id=$1',[first.paymentId])).rows[0].operation_id).toBe(key);
      await expect(restricted.query("INSERT INTO payments(contract_id,branch_id,kind,method,amount_cents,created_by,operation_id) VALUES($1,$2,'rental','cash',30000,$3,$4)",[k,b,m.id,key])).rejects.toMatchObject({code:'23505'});
      await expect(restricted.query('UPDATE payments SET operation_id=NULL WHERE id=$1',[first.paymentId])).rejects.toThrow(/append-only/);
      const expenseHash=(await restricted.query('SELECT operation_hash FROM expenses WHERE id=$1',[expense.id])).rows[0].operation_hash;
      await expect(restricted.query("INSERT INTO expenses(branch_id,category,amount_cents,method,spent_on,created_by,operation_id,operation_hash) VALUES($1,'fuel',10000,'cash',CURRENT_DATE,$2,$3,$4)",[b,m.id,expKey,expenseHash])).rejects.toMatchObject({code:'23505'});
      await expect(restricted.query('UPDATE expenses SET operation_id=NULL,operation_hash=NULL WHERE id=$1',[expense.id])).rejects.toThrow(/append-only/);
    }finally{await restricted.query('RESET ROLE');restricted.release();}
    const passphrase='synthetic-receipt-upgrade-test-only';
    const saved=await createBackup({databaseUrl:RUN_DB_URL,storageDir:TEST_STORAGE_DIR,backupRoot:path.join(root,'backups'),passphrase});
    expect(saved.manifest.problems).toEqual([]);
    expect(saved.manifest.migrations.at(-1)).toBe('0027_cash_recounts');
    expect(saved.manifest.tables.payments).toBe(2);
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
      expect(retry).toMatchObject({paymentId:first.paymentId,replayed:true,balances:{paidCents:50000}});
      expect((await restored.query('SELECT count(*)::int AS n,sum(amount_cents)::int AS amount FROM payments')).rows[0]).toEqual({n:2,amount:50000});
      expect((await restored.query("SELECT to_jsonb(p)-'operation_id' AS row,operation_id FROM payments p WHERE id=$1",[old.id])).rows[0]).toEqual({row:old,operation_id:null});
      expect((await retryAgent.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',expKey).send(expBody).expect(200)).body).toMatchObject({id:expense.id,replayed:true});
      expect((await restored.query("SELECT count(*)::int n,sum(amount_cents)::int amount FROM expenses")).rows[0]).toEqual({n:2,amount:15000});
      expect((await restored.query("SELECT to_jsonb(e)-'operation_id'-'operation_hash' AS row FROM expenses e WHERE id=$1",[oldExpense.id])).rows[0].row).toEqual(oldExpense);
      console.warn(JSON.stringify({test:'expense-upgrade-restore',historicRowsPreserved:2,paymentRows:2,expenseRows:2,paidCents:50000,expensesCents:15000,replayAfterRestore:200,runtimeUniqueGuard:true}));
    }finally{await restored.end();}
  }finally{
    await maintenance.query('DROP DATABASE IF EXISTS "'+target+'" WITH (FORCE)');
    if(roleCreated){await pool.query('DROP OWNED BY "'+role+'"');await pool.query('DROP ROLE "'+role+'"');}
    await pool.end();await dropRunDatabase(maintenance,RUN_DB);await maintenance.end();await rm(root,{recursive:true,force:true});
  }
},60000);
