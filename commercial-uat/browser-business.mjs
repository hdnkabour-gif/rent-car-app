import assert from 'node:assert/strict';
import {appendFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import pg from 'pg';
import request from 'supertest';
import {pino} from 'pino';
import {createApp} from '../server/dist/src/app.js';
import {loadConfig} from '../server/dist/src/config.js';
import {migrate} from '../server/dist/src/db/migrate.js';
import {hashPassword} from '../server/dist/src/auth/password.js';
const require=createRequire(import.meta.url);const {chromium}=require('playwright');
const url=process.env.UAT_DATABASE_URL;assert.match(url||'',/^postgresql:\/\/agent@127\.0\.0\.1:55432\/uat_fleetora_/);
const config=loadConfig({NODE_ENV:'test',DATABASE_URL:url,APP_ORIGINS:'http://127.0.0.1:3310',STORAGE_DIR:process.env.UAT_STORAGE_DIR,LOG_LEVEL:'silent',WEB_DIST_DIR:'web/dist'});
const pool=new pg.Pool({connectionString:url});let server,browser;
const evidence=process.env.UAT_EVIDENCE_FILE || 'commercial-uat/evidence/browser-20261204.jsonl';
try{
 if(process.env.UAT_FRESH_DATABASE==='1') await migrate(pool);
 const password=randomUUID()+'Aa9!',email='browser@commercial-uat.test';await pool.query('INSERT INTO users(email,full_name,role_code,password_hash,is_active) VALUES($1,$2,$3,$4,true) ON CONFLICT(email) DO UPDATE SET password_hash=EXCLUDED.password_hash',[email,'TEST Browser Manager','manager',await hashPassword(password,{log2N:12})]);
 const app=createApp({config,db:pool,logger:pino({level:'silent'})});server=app.listen(3310,'127.0.0.1');await new Promise(resolve=>server.on('listening',resolve));
 browser=await chromium.launch({executablePath:process.env.UAT_CHROMIUM || undefined,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});const page=await browser.newPage({viewport:{width:1440,height:1000}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
 await page.goto('http://127.0.0.1:3310/login');await page.locator('input[name=email]').fill(email);await page.locator('input[name=password]').fill(password);await page.locator('button[type=submit]').click();await page.locator('input[name=password]').waitFor({state:'detached'});await page.locator('main').waitFor();

 const api=request.agent(app),csrf={'X-Requested-With':'fleetora'};await api.post('/api/auth/login').set(csrf).send({email,password}).expect(200);
 const branch=(await api.post('/api/branches').set(csrf).send({code:'UI',name:'TEST Browser Branch',city:'Casablanca'}).expect(201)).body.id;
 const customer=(await api.post('/api/customers').set(csrf).send({fullName:'TEST Browser Customer',phone:'0600000001',birthDate:'1990-01-01',idDocType:'cin',idDocNumber:'TESTUI01',licenceNumber:'TESTUI-L1',licenceIssueDate:'2015-01-01'}).expect(201)).body.customer.id;
 const vehicle=(await api.post('/api/vehicles').set(csrf).send({branchId:branch,plate:'TEST-UI-1',make:'Dacia',model:'Logan',fuelType:'diesel',transmission:'manual',mileageKm:10000,dailyRateCents:30000,depositCents:200000}).expect(201)).body.id;
 await api.post(`/api/vehicles/${vehicle}/transitions`).set(csrf).send({to:'available',expectedStatus:'inspection_pending',mileageKm:10000,fuelEighths:8,cleaned:true}).expect(200);
 const at=d=>new Date(Date.now()+d*86400000).toISOString().slice(0,10)+'T10:00';const reservation=(await api.post('/api/reservations').set(csrf).send({customerId:customer,vehicleId:vehicle,start:at(0),end:at(3)}).expect(201)).body.reservation;
 const contract=(await api.post('/api/contracts/checkout').set(csrf).send({reservationId:reservation.id,kmOut:10000,fuelOut:8,washedOut:true,documentsOut:['Carte grise'],payments:[{kind:'rental',method:'cash',amountCents:30000}]}).expect(201)).body.contract;
 const dir=process.env.UAT_ARTIFACT_DIR,record=r=>{const row={...r,at:new Date().toISOString()};appendFileSync(evidence,JSON.stringify(row)+'\n');console.log(JSON.stringify(row));};
 for(const [lang,width] of [['fr',1440],['ar',390]]){
  await page.setViewportSize({width,height:900});await page.locator(`button[lang=${lang}]`).first().click();
  for(const route of ['vehicles','customers','reservations','contracts','cash','reports',`contracts/${contract.id}`]){
   await page.goto('http://127.0.0.1:3310/'+route);await page.locator('main').waitFor();await page.waitForLoadState('networkidle');const layout=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,width:innerWidth,dir:document.documentElement.dir,text:document.querySelector('main')?.textContent?.length}));assert.ok(layout.text>10);assert.ok(layout.scroll<=width+1,route+' overflow '+JSON.stringify(layout));await page.screenshot({path:`${dir}/business-${lang}-${route.replaceAll('/','-')}.png`,fullPage:true});
  }
  record({id:`RC-22-business-navigation-${lang}-${width}`,status:'PASS',evidence:{routes:7,noHorizontalOverflow:true,formsSubmittedViaUI:false}});
 }
 await page.setViewportSize({width:1440,height:1000});await page.goto(`http://127.0.0.1:3310/contracts/${contract.id}/print`);await page.locator('.print-page').first().waitFor();await page.waitForLoadState('networkidle');const content=await page.locator('.print-root').innerText();assert.ok(content.includes('TEST Browser Customer'));assert.ok(content.includes('TEST-UI-1'));await page.screenshot({path:`${dir}/contract-print.png`,fullPage:true});await page.pdf({path:`${dir}/contract-print.pdf`,format:'A4',printBackground:true,preferCSSPageSize:true});record({id:'RC-06-contract-print-render',status:'PASS',evidence:{syntheticCustomerAndVehicle:true,pdfGenerated:true,visualInspection:'PENDING'}});
 assert.equal(errors.length,0);
}catch(e){const result={id:'RC-22-browser',status:'FAIL',at:new Date().toISOString(),error:e.message};appendFileSync(evidence,JSON.stringify(result)+'\n');console.log(JSON.stringify(result));process.exitCode=1;}finally{await browser?.close();if(server)await new Promise(resolve=>server.close(resolve));await pool.end();}
