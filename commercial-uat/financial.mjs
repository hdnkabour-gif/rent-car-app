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
 const manager=request.agent(app),employee=request.agent(app);let employeeId;
 for(const [role,agent] of [['manager',manager],['employee',employee]]){const password=randomUUID()+'Aa9!',email=role+'-financial@commercial-uat.test';const u=await pool.query('INSERT INTO users(email,full_name,role_code,password_hash,is_active) VALUES($1,$2,$3,$4,true) RETURNING id',[email,'TEST Finance '+role,role,await hashPassword(password,{log2N:12})]);if(role==='employee')employeeId=u.rows[0].id;await agent.post('/api/auth/login').set(csrf).send({email,password}).expect(200);}
 const branch=(await manager.post('/api/branches').set(csrf).send({code:'FIN',name:'TEST Finance',city:'Casablanca'}).expect(201)).body.id;
 await manager.put(`/api/users/${employeeId}/branches`).set(csrf).send({branchIds:[branch]}).expect(204);
 const customer=(await pool.query('SELECT id FROM customers LIMIT 1')).rows[0].id;
 const vehicle=(await manager.post('/api/vehicles').set(csrf).send({branchId:branch,plate:'TEST-FIN-1',make:'Dacia',model:'Logan',fuelType:'diesel',transmission:'manual',mileageKm:10000,dailyRateCents:20000,depositCents:200000}).expect(201)).body.id;
 await manager.post(`/api/vehicles/${vehicle}/transitions`).set(csrf).send({to:'available',expectedStatus:'inspection_pending',mileageKm:10000,fuelEighths:8,cleaned:true}).expect(200);
 const today=new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Casablanca'});
 const at=d=>{let date=new Date(today+'T12:00:00Z');date.setUTCDate(date.getUTCDate()+d);return date.toISOString().slice(0,10)+'T10:00';};
 const reservation=(await manager.post('/api/reservations').set(csrf).send({customerId:customer,vehicleId:vehicle,start:at(0),end:at(3)}).expect(201)).body.reservation;
 const contract=(await manager.post('/api/contracts/checkout').set(csrf).send({reservationId:reservation.id,kmOut:10000,fuelOut:8,washedOut:true,documentsOut:['Carte grise'],payments:[{kind:'deposit_in',method:'cash',amountCents:200000}]}).expect(201)).body.contract;
 // Only synthetic clock fixtures are changed directly; all money mutations use real API.
 await pool.query("UPDATE contracts SET out_at=now()-interval '4 days',planned_end_at=now()-interval '2 hours' WHERE id=$1",[contract.id]);
 const detail=async()=> (await manager.get(`/api/contracts/${contract.id}`).expect(200)).body;
 await scenario('RC-12-checkin',async()=>{const r=await manager.post(`/api/contracts/${contract.id}/checkin`).set(csrf).send({kmIn:10300,fuelIn:8}).expect(200);assert.equal(r.body.contract.status,'closed');const v=(await pool.query('SELECT status,mileage_km FROM vehicles WHERE id=$1',[vehicle])).rows[0];assert.equal(v.status,'inspection_pending');assert.equal(v.mileage_km,10300);return {kmOut:10000,kmIn:10300,driven:300,contractStatus:'closed',vehicleStatus:v.status};});
 await scenario('RC-13-manager-late-fee',async()=>{await employee.post(`/api/contracts/${contract.id}/late-fee`).set(csrf).send({decision:'charge',unit:'hour',quantity:1,unitCents:30000}).expect(403);await manager.post(`/api/contracts/${contract.id}/late-fee`).set(csrf).send({decision:'charge',unit:'hour',quantity:1,unitCents:30000}).expect(200);assert.equal((await detail()).balances.totalCents,90000);return {employee:403,manager:200,baseCents:60000,feeCents:30000,totalCents:90000};});
 await manager.post(`/api/contracts/${contract.id}/payments`).set(csrf).send({kind:'rental',method:'cash',amountCents:90000}).expect(201);
 await manager.post(`/api/contracts/${contract.id}/late-fee`).set(csrf).send({decision:'waive',reason:'TEST waived fee'}).expect(200);
 const payment=(await detail()).payments.find(p=>p.kind==='rental');
 const refund=(agent,amount)=>agent.post(`/api/contracts/${contract.id}/payments/${payment.id}/refund`).set(csrf).send({amountCents:amount,method:'cash',reason:'TEST refund'});
 await scenario('RC-16-positive-entitlement-bounds',async()=>{const before=await detail();const r=await refund(manager,40000).expect(409);assert.equal(r.body.error.code,'refund_exceeded');await refund(employee,30000).expect(403);const after=await detail();assert.deepEqual(after.balances,before.balances);assert.equal(after.payments.length,before.payments.length);return {entitlementCents:30000,attemptCents:40000,managerExcess:409,employee:403,unchanged:true};});
 await scenario('RC-15-refund-direction-replay',async()=>{await refund(manager,30000).expect(201);await refund(manager,30000).expect(409);const d=await detail();assert.equal(d.balances.paidCents,60000);assert.equal(d.balances.restCents,0);const refunds=d.payments.filter(p=>p.kind==='rental_refund');assert.equal(refunds.length,1);assert.equal(refunds[0].refundsId,payment.id);return {paidBeforeCents:90000,refundCents:30000,paidAfterCents:60000,remainingCents:0,refundRows:1,replay:409};});
 await scenario('RC-14-deposit-retention',async()=>{for(const p of [{kind:'deposit_kept',amountCents:30000,reason:'TEST damage'},{kind:'deposit_out',amountCents:170000,reason:'TEST remaining deposit'}])await manager.post(`/api/contracts/${contract.id}/payments`).set(csrf).send({...p,method:'cash'}).expect(201);const b=(await detail()).balances;assert.equal(b.depositHeldCents,0);assert.equal(b.depositKeptCents,30000);assert.equal(b.depositReturnedCents,170000);assert.equal(b.paidCents,60000);return {receivedCents:200000,keptCents:30000,returnedCents:170000,heldCents:0,rentalPaidCents:60000};});
 await scenario('RC-17-cash-reconciliation',async()=>{const d=(await manager.get(`/api/cash/day?branchId=${branch}&date=${today}`).expect(200)).body;assert.equal(d.expectedCashCents,90000);const r=(await manager.post('/api/cash/close').set(csrf).send({branchId:branch,date:today,countedCashCents:90000}).expect(201)).body;assert.equal(r.differenceCents,0);await manager.post('/api/cash/close').set(csrf).send({branchId:branch,date:today,countedCashCents:90000}).expect(409);return {rentalNetCents:60000,depositNetCents:30000,expectedCents:90000,countedCents:90000,difference:0,duplicateClose:409,openingFloatScenario:'BLOCKED: no opening-float endpoint in current API'};});
} finally {await pool.end();}
