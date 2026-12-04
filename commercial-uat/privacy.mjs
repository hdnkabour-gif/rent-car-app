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
 const manager=request.agent(app),employee=request.agent(app);
 for(const [role,agent] of [['manager',manager],['employee',employee]]){const password=randomUUID()+'Aa9!',email=role+'-privacy@commercial-uat.test';await pool.query('INSERT INTO users(email,full_name,role_code,password_hash,is_active) VALUES($1,$2,$3,$4,true)',[email,'TEST Privacy '+role,role,await hashPassword(password,{log2N:12})]);await agent.post('/api/auth/login').set(csrf).send({email,password}).expect(200);}
 const branch=(await manager.post('/api/branches').set(csrf).send({code:'SEC',name:'TEST Security',city:'Casablanca'}).expect(201)).body.id;
 const payload={branchId:branch,plate:'TEST-SEC-1',make:'Dacia',model:'Logan',fuelType:'diesel',transmission:'manual',mileageKm:1000,dailyRateCents:30000,depositCents:200000};let car;
 await scenario('RC-02-vehicle-uniqueness',async()=>{car=(await manager.post('/api/vehicles').set(csrf).send(payload).expect(201)).body.id;await manager.post('/api/vehicles').set(csrf).send(payload).expect(409);return {created:201,duplicate:409};});
 const at=d=>new Date(Date.now()+d*86400000).toISOString().slice(0,10)+'T10:00';
 const customer=(await manager.post('/api/customers').set(csrf).send({fullName:'TEST Recent Licence',phone:'0600000019',birthDate:'1990-01-01',licenceNumber:'TEST-NEW',licenceIssueDate:new Date(Date.now()-180*86400000).toISOString().slice(0,10)}).expect(201)).body.customer.id;
 let reservation;
 await scenario('RC-03-price-and-RC-07-new-licence-warning',async()=>{const r=await manager.post('/api/reservations').set(csrf).send({customerId:customer,vehicleId:car,start:at(20),end:at(23)}).expect(201);reservation=r.body.reservation;assert.equal(reservation.days,3);assert.equal(reservation.totalCents,90000);assert.ok(r.body.warnings.includes('customer_licence_new'));return {days:3,dailyCents:30000,totalCents:90000,licenceWarning:true};});
 await scenario('RC-05-reservation-cancel',async()=>{const before=Number((await pool.query('SELECT count(*) AS n FROM payments')).rows[0].n);await manager.post(`/api/reservations/${reservation.id}/cancel`).set(csrf).send({reason:'TEST cancellation'}).expect(200);assert.equal((await pool.query('SELECT status FROM reservations WHERE id=$1',[reservation.id])).rows[0].status,'cancelled');assert.equal(Number((await pool.query('SELECT count(*) AS n FROM payments')).rows[0].n),before);return {status:'cancelled',paymentRowsUnchanged:true,advanceDepositCase:'NOT RUN'};});
 const invite=async()=> (await manager.post('/api/customer-intakes').set(csrf).send({vehicleId:car,start:at(25),end:at(26),expiryMinutes:60}).expect(201)).body;
 const a=await invite();let doc;
 await scenario('RC-08-intake-consent-human-review',async()=>{
  const pdf=Buffer.from('%PDF-1.4\nTEST SYNTHETIC NOT REAL ID');
  await request(app).post(`/api/guest-intakes/${a.id}/documents/id_front`).set(csrf).set('x-intake-code',a.code).set('content-type','application/pdf').send(pdf).expect(400);
  await request(app).post(`/api/guest-intakes/${a.id}/documents/id_front`).set(csrf).set('x-intake-code',a.code).set('x-privacy-consent','yes').set('content-type','application/pdf').send(pdf).expect(201);
  await request(app).post(`/api/guest-intakes/${a.id}/submit`).set(csrf).send({code:a.code}).expect(200);
  doc=(await manager.get(`/api/customer-intakes/${a.id}`).expect(200)).body.documents[0];
  await employee.post(`/api/customer-intakes/${a.id}/documents/${doc.id}/analyze`).set(csrf).expect(403);
  await manager.post(`/api/customer-intakes/${a.id}/documents/${doc.id}/analyze`).set(csrf).expect(503);
  const attached=await manager.post(`/api/customer-intakes/${a.id}/attach`).set(csrf).send({customerId:customer}).expect(200);assert.equal(attached.body.pendingHumanReview,true);
  return {noConsent:400,upload:201,employeeOCR:403,disabledLocalOCR:503,pendingHumanReview:true,realOCR:'NOT RUN; no external OCR touched'};
 });
 await scenario('RC-18-private-documents',async()=>{const path=`/api/customer-intakes/${a.id}/files/${doc.file_id}`;await request(app).get(path).expect(401);await employee.get(path).expect(403);const r=await manager.get(path).expect(200);assert.equal(r.headers['cache-control'],'private, no-store');return {anonymous:401,unscopedEmployee:403,manager:200,cacheControl:r.headers['cache-control']};});
 await scenario('RC-09-expired-reused-invites',async()=>{await request(app).post(`/api/guest-intakes/${a.id}/verify`).set(csrf).send({code:a.code}).expect(410);const exp=await invite();await pool.query("UPDATE customer_intake_links SET created_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE id=$1",[exp.id]);await request(app).post(`/api/guest-intakes/${exp.id}/verify`).set(csrf).send({code:exp.code}).expect(410);return {acceptedLinkReplay:410,expiredLink:410};});
 await scenario('RC-19-maintenance-checkout',async()=>{await manager.post(`/api/vehicles/${car}/transitions`).set(csrf).send({to:'maintenance',expectedStatus:'inspection_pending',reason:'TEST maintenance'}).expect(200);const r=await manager.post('/api/reservations').set(csrf).send({customerId:customer,vehicleId:car,start:at(28),end:at(29)}).expect(201);assert.ok(r.body.warnings.includes('vehicle_not_ready'));const checkout=await manager.post('/api/contracts/checkout').set(csrf).send({reservationId:r.body.reservation.id,kmOut:1000,fuelOut:8,washedOut:true,documentsOut:[]}).expect(409);assert.equal(checkout.body.error.code,'vehicle_not_ready');return {reservationWarning:true,checkout:409,code:'vehicle_not_ready'};});
 await scenario('RC-20-export-net-refunds',async()=>{const day=new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Casablanca'});const fin=(await pool.query("SELECT id FROM branches WHERE code='FIN'")).rows[0].id;const r=await manager.get(`/api/reports/export.csv?type=payments&from=${day}&to=${day}&branchId=${fin}`).expect(200);assert.ok(r.text.includes('-300,00'));return {export:200,negativeRefundPresent:true,fullTotalsReconciliation:'NOT RUN'};});
} finally {await pool.end();}
