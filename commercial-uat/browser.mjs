import assert from 'node:assert/strict';
import {appendFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import pg from 'pg';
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
 for(const [lang,width] of [['fr',1440],['fr',390],['ar',390]]){await page.setViewportSize({width,height:900});await page.locator(`button[lang=${lang}]`).first().click();await page.waitForFunction(l=>document.documentElement.lang===l,lang);await page.screenshot({path:`${process.env.UAT_ARTIFACT_DIR || 'commercial-uat/evidence'}/fleetora-${lang}-${width}.png`,fullPage:true});const layout=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,viewport:innerWidth,dir:document.documentElement.dir,lang:document.documentElement.lang}));assert.ok(layout.scroll<=layout.viewport+1,`Horizontal overflow ${JSON.stringify(layout)}`);assert.equal(layout.dir,lang==='ar'?'rtl':'ltr');const result={id:`RC-22-browser-${lang}-${width}`,status:'PASS',scope:'Chromium UI smoke',at:new Date().toISOString(),evidence:{...layout,loginSucceeded:true,pageErrors:errors.length,screenshot:`fleetora-${lang}-${width}.png`,fullBusinessForms:'NOT RUN'}};appendFileSync(evidence,JSON.stringify(result)+'\n');console.log(JSON.stringify(result));}
 assert.equal(errors.length,0);
}catch(e){const result={id:'RC-22-browser',status:'FAIL',at:new Date().toISOString(),error:e.message};appendFileSync(evidence,JSON.stringify(result)+'\n');console.log(JSON.stringify(result));process.exitCode=1;}finally{await browser?.close();if(server)await new Promise(resolve=>server.close(resolve));await pool.end();}
