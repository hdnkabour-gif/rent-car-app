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
 const manager=request.agent(app);const password=randomUUID()+'Aa9!',email='gaps-'+randomUUID()+'@commercial-uat.test';await pool.query('INSERT INTO users(email,full_name,role_code,password_hash,is_active) VALUES($1,$2,$3,$4,true)',[email,'TEST Gaps Manager','manager',await hashPassword(password,{log2N:12})]);await manager.post('/api/auth/login').set(csrf).send({email,password}).expect(200);
 const branch=(await manager.post('/api/branches').set(csrf).send({code:'GAP2',name:'TEST Missing Cases',city:'Casablanca'}).expect(201)).body.id;
 const customer=(await pool.query('SELECT id FROM customers LIMIT 1')).rows[0].id;
 const vehicle=(await manager.post('/api/vehicles').set(csrf).send({branchId:branch,plate:'TEST-GAP-2',make:'Dacia',model:'Logan',fuelType:'diesel',transmission:'manual',mileageKm:10000,dailyRateCents:30000,depositCents:0}).expect(201)).body.id;
 await manager.post(`/api/vehicles/${vehicle}/transitions`).set(csrf).send({to:'available',expectedStatus:'inspection_pending',mileageKm:10000,fuelEighths:8,cleaned:true}).expect(200);
 const today=new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Casablanca'});const at=d=>{const date=new Date(today+'T12:00:00Z');date.setUTCDate(date.getUTCDate()+d);return date.toISOString().slice(0,10)+'T10:00';};
 const reservation=(await manager.post('/api/reservations').set(csrf).send({customerId:customer,vehicleId:vehicle,start:at(0),end:at(3)}).expect(201)).body.reservation;let contract;
 await scenario('RC-06-dedicated-checkout',async()=>{contract=(await manager.post('/api/contracts/checkout').set(csrf).send({reservationId:reservation.id,kmOut:10000,fuelOut:8,washedOut:true,documentsOut:['Carte grise'],payments:[]}).expect(201)).body.contract;assert.ok(contract.reference);const v=(await pool.query('SELECT status FROM vehicles WHERE id=$1',[vehicle])).rows[0];assert.equal(v.status,'rented');await manager.post('/api/contracts/checkout').set(csrf).send({reservationId:reservation.id,kmOut:10000,fuelOut:8,washedOut:true,documentsOut:[],payments:[]}).expect(409);const count=(await pool.query('SELECT count(*)::int AS n FROM contracts WHERE reservation_id=$1',[reservation.id])).rows[0].n;assert.equal(count,1);return {uniqueReference:true,contractCount:1,duplicateCheckout:409,vehicleStatus:'rented',kmOut:10000,fuelEighths:8,photos:'NOT RUN'};});
 // Controlled synthetic clock: normal return is now, with planned return one minute later.
 await pool.query("UPDATE contracts SET out_at=now()-interval '3 days',planned_end_at=now()+interval '1 minute' WHERE id=$1",[contract.id]);
 await scenario('RC-12-normal-return',async()=>{const r=await manager.post(`/api/contracts/${contract.id}/checkin`).set(csrf).send({kmIn:10300,fuelIn:8}).expect(200);assert.equal(r.body.contract.status,'closed');const d=(await manager.get(`/api/contracts/${contract.id}`).expect(200)).body;assert.equal(d.balances.totalCents,90000);const v=(await pool.query('SELECT status,mileage_km FROM vehicles WHERE id=$1',[vehicle])).rows[0];assert.equal(v.status,'inspection_pending');assert.equal(v.mileage_km,10300);return {drivenKm:300,normalReturn:true,totalCents:90000,vehicleStatus:v.status};});
} finally {await pool.end();}
