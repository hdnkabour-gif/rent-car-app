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
 const manager=request.agent(app);const password=randomUUID()+'Aa9!',email='reports@commercial-uat.test';await pool.query('INSERT INTO users(email,full_name,role_code,password_hash,is_active) VALUES($1,$2,$3,$4,true)',[email,'TEST Reports','manager',await hashPassword(password,{log2N:12})]);await manager.post('/api/auth/login').set(csrf).send({email,password}).expect(200);
 await scenario('RC-20-full-export-reconciliation',async()=>{const day=new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Casablanca'}),branch=(await pool.query("SELECT id FROM branches WHERE code='FIN'")).rows[0].id;const query=`from=${day}&to=${day}&branchId=${branch}`;const csv=(await manager.get(`/api/reports/export.csv?type=payments&${query}`).expect(200)).text;const lines=csv.replace(/^\uFEFF/,'').split('\r\n').filter(Boolean);const headers=lines.shift().split(';');const rows=lines.map(line=>Object.fromEntries(line.split(';').map((v,i)=>[headers[i],v.replace(/^"|"$/g,'').replace(/""/g,'"').replace(/^'/,'')])));const sum=heading=>rows.filter(r=>r.Rubrique===heading).reduce((s,r)=>s+Math.round(Number(r['Montant MAD'].replace(',','.'))*100),0);const report=(await manager.get(`/api/reports/summary?${query}`).expect(200)).body;assert.equal(sum('Location'),60000);assert.equal(sum('Location'),report.income.rentalCents);assert.equal(sum('Caution'),report.deposits.receivedCents-report.deposits.returnedCents);assert.equal(sum('Caution retenue'),report.income.depositKeptCents);assert.equal(report.income.totalCents,90000);return {csvRentalNetCents:sum('Location'),csvDepositNetCents:sum('Caution'),csvDepositKeptCents:sum('Caution retenue'),incomeCents:report.income.totalCents,allReportTotalsMatch:true};});
} finally {await pool.end();}
