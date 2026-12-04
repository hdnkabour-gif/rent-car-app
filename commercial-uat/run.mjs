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
 await migrate(pool);
 const users={};
 for(const role of ['manager','employee']) {const password=randomUUID()+'Aa9!';const email=role+'@commercial-uat.test'; const {rows}=await pool.query('INSERT INTO users(email,full_name,role_code,password_hash,is_active) VALUES($1,$2,$3,$4,true) RETURNING id',[email,'TEST '+role,role,await hashPassword(password,{log2N:12})]);users[role]={id:rows[0].id,email,password};}
 const manager=request.agent(app),employee=request.agent(app);
 await scenario('RC-01-security',async()=>{
  await request(app).get('/api/users').expect(401);
  for(const [role,agent] of [['manager',manager],['employee',employee]]) await agent.post('/api/auth/login').set(csrf).send({email:users[role].email,password:users[role].password}).expect(200);
  await manager.get('/api/users').expect(200);await employee.get('/api/users').expect(403);
  await employee.patch('/api/users/'+users.employee.id).set(csrf).send({role:'manager'}).expect(403);
  assert.equal((await pool.query('SELECT role_code FROM users WHERE id=$1',[users.employee.id])).rows[0].role_code,'employee');
  return {anonymous:401,employeeAdminAccess:403,selfEscalation:403,roleUnchanged:true,managerAccess:200,ui:'NOT RUN'};
 });
 const branch=(await manager.post('/api/branches').set(csrf).send({code:'UAT',name:'TEST UAT',city:'Casablanca'}).expect(201)).body.id;
 const customer=(await manager.post('/api/customers').set(csrf).send({fullName:'TEST Synthetic Client',phone:'0600000001',birthDate:'1990-01-01',idDocType:'cin',idDocNumber:'TEST0001',licenceNumber:'TEST-L-1',licenceIssueDate:'2015-01-01'}).expect(201)).body.customer.id;
 const vehicle=(await manager.post('/api/vehicles').set(csrf).send({branchId:branch,plate:'99991-أ-1',make:'Dacia',model:'Logan',fuelType:'diesel',transmission:'manual',mileageKm:1000,dailyRateCents:30000,depositCents:200000}).expect(201)).body.id;
 await manager.post(`/api/vehicles/${vehicle}/transitions`).set(csrf).send({to:'available',expectedStatus:'inspection_pending',mileageKm:1000,fuelEighths:8,cleaned:true}).expect(200);
 const at=(d)=>new Date(Date.now()+d*86400000).toISOString().slice(0,10)+'T10:00';
 const reservation=(await manager.post('/api/reservations').set(csrf).send({customerId:customer,vehicleId:vehicle,start:at(1),end:at(4)}).expect(201)).body.reservation;
 assert.equal(reservation.totalCents,90000);
 const contract=(await manager.post('/api/contracts/checkout').set(csrf).send({reservationId:reservation.id,kmOut:1000,fuelOut:8,washedOut:true,documentsOut:['Carte grise'],payments:[]}).expect(201)).body.contract;
 const detail=async()=> (await manager.get(`/api/contracts/${contract.id}`).expect(200)).body;
 await scenario('RC-10-partial-payments',async()=>{
  for(const amountCents of [30000,60000]) await manager.post(`/api/contracts/${contract.id}/payments`).set(csrf).send({kind:'rental',method:'cash',amountCents}).expect(201);
  const d=await detail();assert.equal(d.balances.paidCents,90000);assert.equal(d.balances.restCents,0);
  const payments=d.payments.filter(p=>p.kind==='rental');assert.equal(payments.length,2);assert.equal(new Set(payments.map(p=>p.id)).size,2);
  return {totalCents:90000,paidCents:d.balances.paidCents,restCents:d.balances.restCents,paymentCount:2,uniquePaymentIds:2,printedReceipts:'NOT RUN'};
 });
 await scenario('RC-11-deposit-separation',async()=>{
  await manager.post(`/api/contracts/${contract.id}/payments`).set(csrf).send({kind:'deposit_in',method:'cash',amountCents:200000}).expect(201);
  const d=await detail();assert.equal(d.balances.paidCents,90000);assert.equal(d.balances.restCents,0);assert.equal(d.balances.depositHeldCents,200000);
  return {rentalPaidCents:90000,rentalRestCents:0,depositHeldCents:200000,reportReconciliation:'NOT RUN'};
 });
} finally {await pool.end();}
