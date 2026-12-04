import assert from 'node:assert/strict';
import {appendFileSync, mkdirSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import request from 'supertest';
import {pino} from 'pino';
import {createApp} from '../server/dist/src/app.js';
import {loadConfig} from '../server/dist/src/config.js';
import {migrate} from '../server/dist/src/db/migrate.js';
import {hashPassword} from '../server/dist/src/auth/password.js';
const url=process.env.UAT_DATABASE_URL;
assert.match(url||'',/^postgresql:\/\/agent@127\.0\.0\.1:55432\/uat_fleetora_/);
const storage=process.env.UAT_STORAGE_DIR; assert.ok(storage?.includes('/runtime/uat-'));
mkdirSync(storage,{recursive:true});
const pool=new pg.Pool({connectionString:url});
const config=loadConfig({NODE_ENV:'test',DATABASE_URL:url,APP_ORIGINS:'http://localhost:5173',STORAGE_DIR:storage,LOG_LEVEL:'silent',LOGIN_RATE_LIMIT_MAX:'1000'});
const app=createApp({config,db:pool,logger:pino({level:'silent'})});
const csrf={'X-Requested-With':'fleetora'};
const file=process.env.UAT_EVIDENCE_FILE;
async function scenario(id,fn){try{const evidence=await fn(); const result={id,status:'PASS',scope:'API',at:new Date().toISOString(),evidence};appendFileSync(file,JSON.stringify(result)+'\n');console.log(JSON.stringify(result));}catch(e){const result={id,status:'FAIL',scope:'API',at:new Date().toISOString(),error:e.message};appendFileSync(file,JSON.stringify(result)+'\n');console.log(JSON.stringify(result));throw e;}}
try {
 const manager=request.agent(app);
 const password=randomUUID()+'Aa9!';const email='followup@commercial-uat.test';
 await pool.query('INSERT INTO users(email,full_name,role_code,password_hash,is_active) VALUES($1,$2,$3,$4,true)',[email,'TEST followup','manager',await hashPassword(password,{log2N:12})]);
 await manager.post('/api/auth/login').set(csrf).send({email,password}).expect(200);
 const k=(await pool.query('SELECT id,branch_id,customer_id FROM contracts LIMIT 1')).rows[0];
 const at=(days)=>{const d=new Date(new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Casablanca'})+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+days);return d.toISOString().slice(0,10)+'T10:00';};
 await scenario('RC-04-concurrent-overlap',async()=>{
  const car=(await manager.post('/api/vehicles').set(csrf).send({branchId:k.branch_id,plate:'TEST-RACE-1',make:'Dacia',model:'Logan',fuelType:'diesel',transmission:'manual',mileageKm:1000,dailyRateCents:30000,depositCents:200000}).expect(201)).body.id;
  const payload={customerId:k.customer_id,vehicleId:car,start:at(8),end:at(11)};
  const responses=await Promise.all([manager.post('/api/reservations').set(csrf).send(payload),manager.post('/api/reservations').set(csrf).send(payload)]);
  const statuses=responses.map(r=>r.status).sort();assert.deepEqual(statuses,[201,409]);
  const count=Number((await pool.query("SELECT count(*) AS n FROM reservations WHERE vehicle_id=$1",[car])).rows[0].n);assert.equal(count,1);
  return {concurrentRequests:2,statuses,persistedReservations:count};
 });
 await scenario('RC-16-zero-entitlement-refund',async()=>{
  const before=(await manager.get(`/api/contracts/${k.id}`).expect(200)).body;
  const payment=before.payments.find(p=>p.kind==='rental');
  const r=await manager.post(`/api/contracts/${k.id}/payments/${payment.id}/refund`).set(csrf).send({amountCents:40000,method:'cash',reason:'TEST invalid refund'}).expect(409);
  assert.equal(r.body.error.code,'nothing_to_refund');
  const after=(await manager.get(`/api/contracts/${k.id}`).expect(200)).body;
  assert.deepEqual(after.balances,before.balances);assert.equal(after.payments.length,before.payments.length);
  return {entitlementCents:0,attemptCents:40000,status:409,code:r.body.error.code,balancesAndPaymentCountUnchanged:true,positiveEntitlementBounds:'NOT RUN'};
 });
} finally {await pool.end();}
