import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type TestAgent from 'supertest/lib/agent.js';
import { csvCell } from '../src/routes/reports.js';
import { auditRows, createUser, CSRF, loginAgent, resetDatabase, setupTestApp, type TestContext } from './helpers.js';

// Synthetic data only.
const PDF = Buffer.from('%PDF-1.4\n% fleetora synthetic receipt\n');
const SCAN = Buffer.from('%PDF-1.4\n% fleetora synthetic customer id scan\n');

let ctx: TestContext;
let manager: TestAgent;
let employee: TestAgent; // Casablanca only
let cas: string;
let rak: string;
let car: string;
let client: string;

const at = (days: number, hour = 10) => {
  const d = new Date(Date.now() + days * 86400_000);
  return `${d.toISOString().slice(0, 10)}T${String(hour).padStart(2, '0')}:00`;
};
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Casablanca' }).format(new Date());

async function readyVehicle(branchId: string, plate: string) {
  const v = await manager
    .post('/api/vehicles')
    .set(CSRF)
    .send({ branchId, plate, make: 'Dacia', model: 'Logan', fuelType: 'diesel', transmission: 'manual', mileageKm: 1000, dailyRateCents: 30000 })
    .expect(201);
  await manager.post(`/api/vehicles/${v.body.id}/transitions`).set(CSRF).send({ to: 'available', expectedStatus: 'inspection_pending', mileageKm: 1000, fuelEighths: 8 }).expect(200);
  return v.body.id as string;
}
async function openContract(payments: unknown[] = []) {
  const r = (await employee.post('/api/reservations').set(CSRF).send({ customerId: client, vehicleId: car, start: at(0, 0), end: at(2, 23) }).expect(201)).body.reservation;
  return (await employee.post('/api/contracts/checkout').set(CSRF).send({ reservationId: r.id, kmOut: 1000, fuelOut: 8, payments }).expect(201)).body.contract as { id: string };
}

beforeAll(async () => {
  ctx = await setupTestApp();
});
beforeEach(async () => {
  await resetDatabase(ctx.pool);
  const m = await createUser(ctx.pool, { email: 'm@example.test', role: 'manager', fullName: 'Gérant Démo' });
  const e = await createUser(ctx.pool, { email: 'e@example.test', role: 'employee', fullName: 'Employé Démo' });
  manager = await loginAgent(ctx.app, m.email, m.password);
  cas = (await manager.post('/api/branches').set(CSRF).send({ code: 'CAS', name: 'Casablanca', city: 'Casablanca' })).body.id;
  rak = (await manager.post('/api/branches').set(CSRF).send({ code: 'RAK', name: 'Marrakech', city: 'Marrakech' })).body.id;
  await manager.put(`/api/users/${e.id}/branches`).set(CSRF).send({ branchIds: [cas] }).expect(204);
  employee = await loginAgent(ctx.app, e.email, e.password);
  await ctx.pool.query(`UPDATE company_settings SET trade_name = 'Location Démo' WHERE id = 1`);
  car = await readyVehicle(cas, '99991-أ-1');
  client = (await manager.post('/api/customers').set(CSRF).send({ fullName: 'Client Démo', phone: '0600000001', birthDate: '1990-01-01', licenceNumber: 'L-1', preferredLanguage: 'ar' }).expect(201)).body.customer.id;
});
afterAll(async () => {
  await ctx.pool.end();
});

describe('expenses', () => {
  it('employee records an expense in his branch only; dates not in the future; corrections by reversal (manager)', async () => {
    const res = await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({ branchId: cas, vehicleId: car, category: 'fuel', amountCents: 25000, method: 'cash', supplier: 'Station Démo' }).expect(201);
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({ branchId: rak, category: 'fuel', amountCents: 100, method: 'cash' }).expect(403);
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({ branchId: cas, category: 'fuel', amountCents: 100, method: 'cash', spentOn: at(3).slice(0, 10) }).expect(400);
    await employee.post(`/api/cash/expenses/${res.body.id}/reverse`).set(CSRF).send({ reason: 'Erreur' }).expect(403);
    await manager.post(`/api/cash/expenses/${res.body.id}/reverse`).set(CSRF).send({ reason: 'Saisi deux fois' }).expect(201);
    await manager.post(`/api/cash/expenses/${res.body.id}/reverse`).set(CSRF).send({ reason: 'Encore' }).expect(409);
    const list = (await employee.get('/api/cash/expenses').expect(200)).body.items;
    expect(list.map((x: { kind: string }) => x.kind).sort()).toEqual(['expense', 'reversal']);
    await expect(ctx.pool.query('UPDATE expenses SET amount_cents = 1')).rejects.toThrow(/append-only/);
    await expect(ctx.pool.query('DELETE FROM expenses')).rejects.toThrow(/append-only/);
  });

  it('REVIEW CASE: a receipt id can never be used to reach another document (IDOR)', async () => {
    // A customer ID scan uploaded by the manager…
    const scan = (await manager.post(`/api/customers/${client}/documents?kind=id_front`).set(CSRF).set('Content-Type', 'application/pdf').send(SCAN).expect(201)).body;
    // …cannot be attached as "receipt" by someone else to download it.
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({ branchId: cas, category: 'office', amountCents: 100, method: 'cash', receiptFileId: scan.file.id }).expect(400);
    const own = (await employee.post('/api/cash/expenses/receipt').set(CSRF).set('Content-Type', 'application/pdf').send(PDF).expect(201)).body;
    const e = (await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({ branchId: cas, category: 'office', amountCents: 100, method: 'cash', receiptFileId: own.fileId }).expect(201)).body;
    const f = await employee.get(`/api/cash/expenses/${e.id}/receipt`).expect(200);
    expect(Buffer.compare(f.body, PDF)).toBe(0);
  });
  it('RC-04: independent employees may attach an identical receipt only after each uploads it', async () => {
    const other = await createUser(ctx.pool, { email: 'receipt-b@example.test', role: 'employee', fullName: 'Employé B Démo' });
    const third = await createUser(ctx.pool, { email: 'receipt-c@example.test', role: 'employee', fullName: 'Employé C Démo' });
    for (const u of [other, third]) {
      await manager.put(`/api/users/${u.id}/branches`).set(CSRF).send({ branchIds: [cas] }).expect(204);
    }
    const second = await loginAgent(ctx.app, other.email, other.password);
    const unclaimed = await loginAgent(ctx.app, third.email, third.password);
    const endpoint = '/api/cash/expenses/receipt';
    const a = (await employee.post(endpoint).set(CSRF).set('Content-Type', 'application/pdf').send(PDF).expect(201)).body.fileId;
    const b = (await second.post(endpoint).set(CSRF).set('Content-Type', 'application/pdf').send(PDF).expect(201)).body.fileId;

    expect(a).toBe(b); // one immutable stored-file row and one content-addressed blob
    const files = await ctx.pool.query('SELECT count(*)::int AS n FROM stored_files WHERE id = $1', [a]);
    expect(files.rows[0].n).toBe(1);
    const claims = await ctx.pool.query('SELECT count(*)::int AS n FROM expense_receipt_upload_claims WHERE file_id = $1', [a]);
    expect(claims.rows[0].n).toBe(2);

    const expense = { branchId: cas, category: 'office', amountCents: 1234, method: 'cash', receiptFileId: b };
    const saved = (await second.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send(expense).expect(201)).body;
    const downloaded = await second.get(`/api/cash/expenses/${saved.id}/receipt`).expect(200);
    expect(Buffer.compare(downloaded.body, PDF)).toBe(0);
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send(expense).expect(201);
    await unclaimed.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send(expense).expect(400);

    // Even a manager cannot attach a scan uploaded under the customer-document route.
    const scan = (await manager.post(`/api/customers/${client}/documents?kind=id_front`)
      .set(CSRF).set('Content-Type', 'application/pdf').set('x-file-name', 'private-client-id.pdf')
      .send(SCAN).expect(201)).body.file.id;
    await manager.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({ ...expense, receiptFileId: scan }).expect(400);

    // If the employee physically uploads those identical bytes as a receipt, access is earned
    // through the receipt endpoint — but the first uploader's private filename must not leak.
    const reassigned = (await employee.post(endpoint).set(CSRF).set('Content-Type', 'application/pdf')
      .send(SCAN).expect(201)).body.fileId;
    expect(reassigned).toBe(scan);
    const sameBytes = (await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID())
      .send({ ...expense, receiptFileId: reassigned }).expect(201)).body;
    const receipt = await employee.get(`/api/cash/expenses/${sameBytes.id}/receipt`).expect(200);
    expect(receipt.headers['content-disposition']).toContain('receipt.pdf');
    expect(receipt.headers['content-disposition']).not.toContain('private-client-id');

    await expect(ctx.pool.query('DELETE FROM expense_receipt_upload_claims')).rejects.toThrow(/append-only/);
  });

});

describe('cash closing', () => {
  it('RECOUNT equal-net changes invalidate old count; explicit retry-safe new count preserves history and reconciles once',async()=>{
    const contract=await openContract();
    const url='/api/cash/day?branchId='+cas;
    await manager.post('/api/cash/open').set(CSRF).send({branchId:cas,date:today(),amountCents:20000,reason:'TEST opening'}).expect(201);
    await manager.post('/api/cash/close').set(CSRF).send({branchId:cas,date:today(),countedCashCents:19000,notes:'TEST first count'}).expect(201);
    const before=(await manager.get(url).expect(200)).body;
    const old=before.review.lastCount.id;
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({branchId:cas,category:'parking',amountCents:5000,method:'cash'}).expect(201);
    await employee.post('/api/contracts/'+contract.id+'/payments').set(CSRF).set('Idempotency-Key',randomUUID()).send({kind:'rental',method:'cash',amountCents:5000}).expect(201);
    const after=(await manager.get(url).expect(200)).body;
    expect(after.expectedCashCents).toBe(20000);
    expect(after.ledgerRevision).not.toBe(before.ledgerRevision);
    expect(after.closing.changedSince).toBe(true);
    const adjust={id:randomUUID(),branchId:cas,kind:'variance',signedCents:-1000,reason:'TEST approved discrepancy',closingId:old};
    await manager.post('/api/cash/adjustments').set(CSRF).send(adjust).expect(409);
    const body={branchId:cas,date:today(),countedCashCents:19000,notes:'TEST recount after movements',supersedesId:old,operationId:randomUUID(),observedRevision:after.ledgerRevision};
    await employee.post('/api/cash/close').set(CSRF).send(body).expect(403);
    const emp=(await ctx.pool.query("SELECT id FROM users WHERE email='e@example.test'")).rows[0].id;
    await manager.put('/api/users/'+emp+'/grants').set(CSRF).send({permissions:['cash.close']}).expect(204);
    await employee.post('/api/cash/close').set(CSRF).send(body).expect(403);
    await manager.post('/api/cash/close').set(CSRF).send({...body,observedRevision:before.ledgerRevision}).expect(409);
    const [one,two]=await Promise.all([manager.post('/api/cash/close').set(CSRF).send(body),manager.post('/api/cash/close').set(CSRF).send(body)]);
    expect([one.status,two.status].sort()).toEqual([200,201]);
    expect(one.body.countId).toBe(body.operationId);
    await manager.post('/api/cash/close').set(CSRF).send({...body,operationId:randomUUID()}).expect(409);
    await manager.post('/api/cash/close').set(CSRF).send({...body,countedCashCents:18000}).expect(409);
    await manager.post('/api/cash/adjustments').set(CSRF).send(adjust).expect(409);
    const latest=(await manager.get(url).expect(200)).body.review.lastCount;
    expect(latest).toMatchObject({id:body.operationId,supersedesId:old,differenceCents:-1000});
    const settle={...adjust,id:randomUUID(),closingId:latest.id};
    await manager.post('/api/cash/adjustments').set(CSRF).send(settle).expect(201);
    await manager.post('/api/cash/adjustments').set(CSRF).send(settle).expect(201);
    await manager.post('/api/cash/adjustments').set(CSRF).send({...settle,id:randomUUID()}).expect(409);
    expect((await manager.get(url).expect(200)).body.expectedCashCents).toBe(19000);
    expect((await ctx.pool.query('SELECT count(*)::int n FROM cash_closings')).rows[0].n).toBe(2);
    expect((await ctx.pool.query('SELECT count(*)::int n FROM cash_adjustments')).rows[0].n).toBe(1);
    expect((await ctx.pool.query('SELECT counted_cash_cents::int AS counted FROM cash_closings WHERE id=$1',[old])).rows[0].counted).toBe(19000);
    expect((await manager.get('/api/cash/closings?branchId='+cas).expect(200)).body.items).toHaveLength(2);
    const actor=(await ctx.pool.query("SELECT id FROM users WHERE email='m@example.test'")).rows[0].id;
    const x=randomUUID(),y=randomUUID();
    await expect(ctx.pool.query(`INSERT INTO cash_closings(id,branch_id,business_date,expected_cash_cents,counted_cash_cents,difference_cents,totals,notes,closed_by,supersedes_id,ledger_revision)
      VALUES ($1,$3,$4,0,0,0,'{}','TEST cycle',$5,$2,$6),($2,$3,$4,0,0,0,'{}','TEST cycle',$5,$1,$6)`,[x,y,rak,today(),actor,after.ledgerRevision])).rejects.toMatchObject({code:'23503'});
    expect((await ctx.pool.query('SELECT count(*)::int n FROM cash_closings')).rows[0].n).toBe(2);
    console.warn('RECOUNT-EVIDENCE',JSON.stringify({equalNet:20000,staleRefused:true,history:2,adjustments:1,finalCash:19000}));
  });

  // Observe an actual PostgreSQL lock waiter, not just a slow HTTP response.
  it.each(['expense','payment','maintenance','expense reversal','other branch'] as const)(
    'BOUNDARY cash lock serializes %s writes with a physical settlement', async (kind) => {
    const key = randomUUID();
    const expense = {branchId:cas,category:'parking',amountCents:5000,method:'cash'};
    const contract = kind==='payment' ? await openContract() : undefined;
    const original = kind==='expense reversal'
      ? (await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send(expense).expect(201)).body.id
      : undefined;
    const holder = await ctx.pool.connect();
    let pending: Promise<void> | undefined;
    let status: number | undefined;
    let requestError: unknown;
    let finished = false;
    let waiting = false;
    let finishedBeforeUnlock: boolean | undefined;
    try {
      await holder.query('BEGIN');
      const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['cash-continuity:' + cas]);
      const request = kind==='payment'
        ? employee.post('/api/contracts/'+contract!.id+'/payments').set(CSRF).set('Idempotency-Key',key).send({kind:'rental',method:'cash',amountCents:30000})
        : kind==='maintenance'
          ? manager.post('/api/maintenance/vehicles/'+car+'/records').set(CSRF).set('Idempotency-Key',key).send({item:'oil_change',doneOn:today(),km:1500,costCents:5000,paidWith:'cash'})
          : kind==='expense reversal'
            ? manager.post('/api/cash/expenses/'+original+'/reverse').set(CSRF).send({reason:'TEST correction'})
            : kind==='other branch'
              ? manager.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',key).send({...expense,branchId:rak})
              : employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',key).send(expense);
      pending = request.then(r => {status = r.status; finished = true;}, e => {requestError=e; finished=true;});
      for (let i=0; i<50; i++) {
        const locks = await ctx.pool.query(`SELECT 1 FROM pg_locks h JOIN pg_locks w
          ON h.locktype=w.locktype AND h.database=w.database AND h.classid=w.classid
          AND h.objid=w.objid AND h.objsubid=w.objsubid
          WHERE h.pid=$1 AND h.locktype='advisory' AND h.granted AND NOT w.granted`, [pid]);
        if (locks.rowCount) {waiting=true; break;}
        if (finished) break;
        await new Promise(resolve => setTimeout(resolve,100));
      }
      finishedBeforeUnlock = finished;
      console.warn('CASH-LOCK-BOUNDARY',JSON.stringify({kind,finishedBeforeUnlock,lockWaitSeen:waiting,statusBeforeUnlock:status}));
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      if (pending) await pending;
    }
    if (requestError) throw requestError;
    expect(status).toBe(201);
    expect(waiting).toBe(kind!=='other branch');
    expect(finishedBeforeUnlock).toBe(kind==='other branch');
  },15000);

  it('BOUNDARY prior count shortage after ordinary expense keeps operations running but defers variance approval',async()=>{
    const url='/api/cash/day?branchId='+cas;
    await manager.post('/api/cash/open').set(CSRF).send({branchId:cas,date:today(),amountCents:20000,reason:'TEST opening'}).expect(201);
    await manager.post('/api/cash/close').set(CSRF).send({branchId:cas,date:today(),countedCashCents:19000,notes:'TEST shortage'}).expect(201);
    const counted=(await manager.get(url).expect(200)).body.review.lastCount;
    expect(counted).toMatchObject({countedCashCents:19000,differenceCents:-1000,adjusted:false});
    const expense=()=>employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({branchId:cas,category:'parking',amountCents:5000,method:'cash'});
    await expense().expect(201);
    const adjust={id:randomUUID(),branchId:cas,kind:'variance',signedCents:-1000,reason:'TEST confirmed shortage',closingId:counted.id};
    const rejected=await manager.post('/api/cash/adjustments').set(CSRF).send(adjust).expect(409);
    expect(rejected.body.error.code).toBe('stale_variance');
    const recount=await manager.post('/api/cash/close').set(CSRF).send({branchId:cas,date:today(),countedCashCents:14000,notes:'TEST recount'}).expect(409);
    expect(recount.body.error.code).toBe('already_closed');
    await expense().expect(201);
    const after=(await manager.get(url).expect(200)).body;
    expect(after).toMatchObject({expectedCashCents:10000,netAdjustmentsCents:0,closing:{countedCashCents:19000,changedSince:true}});
    expect((await ctx.pool.query('SELECT count(*)::int n FROM cash_adjustments')).rows[0].n).toBe(0);
    expect((await ctx.pool.query('SELECT count(*)::int n FROM expenses')).rows[0].n).toBe(2);
    console.warn('VARIANCE-BOUNDARY',JSON.stringify({adjustment:rejected.body.error.code,recount:recount.body.error.code,operationsContinue:true,expectedCashCents:after.expectedCashCents}));
  });

  it('RC17 continuity carries only calculated cash across skipped days and keeps operations running',async()=>{
    const d=(offset:number)=>{const x=new Date(today()+'T12:00:00Z');x.setUTCDate(x.getUTCDate()+offset);return x.toISOString().slice(0,10);};
    const url=(date:string,branch=cas)=>`/api/cash/day?branchId=${branch}&date=${date}`;
    const managerId=(await ctx.pool.query("SELECT id FROM users WHERE email='m@example.test'")).rows[0].id;
    const employeeId=(await ctx.pool.query("SELECT id FROM users WHERE email='e@example.test'")).rows[0].id;
    // No starting count or manager approval: ordinary authorized work is still possible.
    const k=await openContract([]);
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({branchId:cas,category:'parking',amountCents:1000,method:'cash'}).expect(201);
    expect((await employee.get(url(today())).expect(200)).body).toMatchObject({balanceKnown:false,openingCashCents:null,netCashMovementCents:-1000});
    // Time-shifted, synthetic ledger fixture only; never update historical ledger rows.
    await ctx.pool.query('INSERT INTO cash_openings(branch_id,business_date,amount_cents,reason,opened_by) VALUES($1,$2,20000,$3,$4)',[cas,d(-9),'TEST initial counted amount',managerId]);
    const receipt=(await ctx.pool.query(`INSERT INTO payments(contract_id,branch_id,kind,method,amount_cents,created_by,created_at) VALUES($1,$2,'rental','cash',90000,$3,$4::date+interval '12 hours') RETURNING id`,[k.id,cas,employeeId,d(-9)])).rows[0].id;
    await ctx.pool.query(`INSERT INTO payments(contract_id,branch_id,kind,method,amount_cents,refunds_id,reason,created_by,created_at) VALUES($1,$2,'rental_refund','cash',30000,$3,'TEST refund',$4,$5::date+interval '13 hours')`,[k.id,cas,receipt,managerId,d(-9)]);
    await ctx.pool.query(`INSERT INTO payments(contract_id,branch_id,kind,method,amount_cents,created_by,created_at) VALUES($1,$2,'rental','cash',50000,$3,$4::date+interval '12 hours'),($1,$2,'deposit_in','cheque',200000,$3,$4::date+interval '13 hours')`,[k.id,cas,employeeId,d(-8)]);
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({branchId:cas,category:'washing',amountCents:10000,method:'cash',spentOn:d(-8)}).expect(201);
    expect((await employee.get(url(d(-10))).expect(200)).body).toMatchObject({balanceKnown:false,openingCashCents:null});
    expect((await employee.get(url(d(-9))).expect(200)).body).toMatchObject({openingSource:'initial',openingCashCents:20000,netCashMovementCents:60000,expectedCashCents:80000});
    expect((await employee.get(url(d(-8))).expect(200)).body).toMatchObject({openingSource:'carried',openingCashCents:80000,netCashMovementCents:40000,expectedCashCents:120000});
    expect((await employee.get(url(d(-1))).expect(200)).body).toMatchObject({openingCashCents:120000,expectedCashCents:120000,review:{lastCount:null}});
    expect((await employee.get(url(today())).expect(200)).body).toMatchObject({openingCashCents:120000,expectedCashCents:119000});
    expect((await manager.get(url(today(),rak)).expect(200)).body).toMatchObject({balanceKnown:false,openingCashCents:null});
    await employee.get(url(today(),rak)).expect(403);
    const counts=async()=> (await ctx.pool.query('SELECT (SELECT count(*) FROM payments)::int AS payments,(SELECT count(*) FROM cash_openings)::int AS openings,(SELECT count(*) FROM cash_closings)::int AS closings')).rows[0];
    const before=await counts();await employee.get(url(today())).expect(200);await employee.get(url(today())).expect(200);expect(await counts()).toEqual(before);
    await manager.post('/api/cash/open').set(CSRF).send({branchId:cas,date:today(),amountCents:120000,reason:'TEST duplicate opening'}).expect(409);
    await employee.put('/api/cash/review-settings').set(CSRF).send({branchId:cas,cadence:'weekly'}).expect(403);
    for(const [cadence,due] of [['daily',true],['weekly',true],['monthly',false],['manual',false]] as const){
      await manager.put('/api/cash/review-settings').set(CSRF).send({branchId:cas,cadence}).expect(200);
      const day=(await employee.get(url(today())).expect(200)).body;
      expect(day.review).toMatchObject({cadence,reviewDue:due,lastCount:null});
      expect(day.expectedCashCents).toBe(119000);
    }
    // Close on manager's chosen day, not at the cadence boundary. Count does not erase the difference.
    await manager.post('/api/cash/close').set(CSRF).send({branchId:cas,date:today(),countedCashCents:117000,notes:'TEST unexplained 20 MAD'}).expect(201);
    const closed=(await employee.get(url(today())).expect(200)).body;
    expect(closed).toMatchObject({expectedCashCents:119000,review:{lastCount:{countedCashCents:117000,differenceCents:-2000,balanceKnown:true,adjusted:false}}});
    const id='11111111-1111-4111-8111-111111111111';
    const adjustment={id,branchId:cas,kind:'variance',signedCents:-2000,reason:'TEST approved shortage',closingId:closed.review.lastCount.id};
    await employee.post('/api/cash/adjustments').set(CSRF).send(adjustment).expect(403);
    await manager.post('/api/cash/adjustments').set(CSRF).send({...adjustment,signedCents:-1000}).expect(409);
    await manager.post('/api/cash/adjustments').set(CSRF).send(adjustment).expect(201);
    await manager.post('/api/cash/adjustments').set(CSRF).send(adjustment).expect(201);
    await manager.post('/api/cash/adjustments').set(CSRF).send({...adjustment,id:'22222222-2222-4222-8222-222222222222'}).expect(409);
    expect((await employee.get(url(today())).expect(200)).body).toMatchObject({expectedCashCents:117000,netAdjustmentsCents:-2000,review:{lastCount:{adjusted:true,differenceCents:-2000}},closing:{expectedCashCents:119000,countedCashCents:117000}});
    expect((await ctx.pool.query('SELECT count(*)::int AS n FROM cash_adjustments')).rows[0].n).toBe(1);
    // Work continues even after a count, as in the legacy policy; the closing snapshot stays immutable.
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({branchId:cas,category:'parking',amountCents:500,method:'cash'}).expect(201);
    expect((await employee.get(url(today())).expect(200)).body).toMatchObject({expectedCashCents:116500,closing:{expectedCashCents:119000,changedSince:true}});
    expect((await employee.get(url(d(1))).expect(200)).body).toMatchObject({openingSource:'carried',openingCashCents:116500,expectedCashCents:116500});
    await expect(ctx.pool.query('UPDATE cash_review_settings SET cadence=\'daily\'')).rejects.toThrow(/append-only/);
    await expect(ctx.pool.query('DELETE FROM cash_adjustments')).rejects.toThrow(/append-only/);
  });
  it('RC17 continuity serialises initial opening versus closing and supports explicit delegated counting',async()=>{
    const open={branchId:cas,date:today(),amountCents:20000,reason:'TEST first opening'};
    const close={branchId:cas,date:today(),countedCashCents:20000,notes:'TEST counted'};
    const results=await Promise.all([manager.post('/api/cash/open').set(CSRF).send(open),manager.post('/api/cash/close').set(CSRF).send(close)]);
    expect(results[1]!.status).toBe(201);
    expect([201,409]).toContain(results[0]!.status);
    const day=(await employee.get(`/api/cash/day?branchId=${cas}`).expect(200)).body;
    expect(day.closing.balanceKnown).toBe(results[0]!.status===201);
    expect(day.closing.expectedCashCents).toBe(results[0]!.status===201?20000:0);
    const e=(await ctx.pool.query("SELECT id FROM users WHERE email='e@example.test'")).rows[0].id;
    await manager.put(`/api/users/${e}/grants`).set(CSRF).send({permissions:['cash.close']}).expect(204);
    await employee.post('/api/cash/open').set(CSRF).send(open).expect(403);
    await employee.put('/api/cash/review-settings').set(CSRF).send({branchId:cas,cadence:'manual'}).expect(403);
    await employee.post('/api/cash/close').set(CSRF).send({...close,branchId:rak}).expect(403);
    const yesterday=(await ctx.pool.query("SELECT ((now() AT TIME ZONE 'Africa/Casablanca')::date-1)::text AS d")).rows[0].d;
    await employee.post('/api/cash/close').set(CSRF).send({...close,date:yesterday,countedCashCents:0}).expect(201);
  });
  it('RC17 opening float is independent of receipts, immutable and scoped', async () => {
    const open = (amountCents:number, branchId=cas, date=today())=>({branchId,date,amountCents,reason:'Counted physical cash'});
    const dayUrl = `/api/cash/day?branchId=${cas}`;
    expect((await employee.get(dayUrl).expect(200)).body.openingCashCents).toBeNull();
    await employee.post('/api/cash/open').set(CSRF).send(open(20000)).expect(403);
    await manager.post('/api/cash/open').set(CSRF).send(open(-1)).expect(400);
    await manager.post('/api/cash/open').set(CSRF).send(open(1.5)).expect(400);
    await manager.post('/api/cash/open').set(CSRF).send(open(20000,cas,at(1).slice(0,10))).expect(400);
    const attempts=await Promise.all([manager.post('/api/cash/open').set(CSRF).send(open(20000)),manager.post('/api/cash/open').set(CSRF).send(open(20000))]);
    expect(attempts.map(r=>r.status).sort()).toEqual([201,409]);
    await openContract([{kind:'rental',method:'cash',amountCents:90000},{kind:'deposit_in',method:'cheque',amountCents:200000,reference:'TEST'}]);
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({branchId:cas,category:'washing',amountCents:30000,method:'cash'}).expect(201);
    const day=(await employee.get(dayUrl).expect(200)).body;
    expect(day).toMatchObject({openingCashCents:20000,netCashMovementCents:60000,expectedCashCents:80000,totals:{rental:{cash:90000},depositIn:{cheque:200000}}});
    expect((await manager.get(`/api/cash/day?branchId=${rak}`).expect(200)).body.openingCashCents).toBeNull();
    await manager.post('/api/cash/open').set(CSRF).send(open(0,rak)).expect(201);
    expect((await manager.get(`/api/cash/day?branchId=${rak}`).expect(200)).body.openingCashCents).toBe(0);
    await manager.post('/api/cash/close').set(CSRF).send({branchId:cas,date:today(),countedCashCents:79000}).expect(400);
    await manager.post('/api/cash/close').set(CSRF).send({branchId:cas,date:today(),countedCashCents:79000,notes:'Missing 10 MAD'}).expect(201);
    const closed=(await employee.get(dayUrl).expect(200)).body.closing;
    expect(closed).toMatchObject({openingCashCents:20000,expectedCashCents:80000,countedCashCents:79000,differenceCents:-1000});
    await manager.post('/api/cash/open').set(CSRF).send(open(20000)).expect(409);
    await expect(ctx.pool.query('UPDATE cash_openings SET amount_cents=0 WHERE branch_id=$1',[cas])).rejects.toThrow(/append-only/);
    expect(await auditRows(ctx.pool,'cash.open')).toHaveLength(2);
  });
  it('expected cash = cash in − cash out; cheques and cards apart; closing once, with a reason for any difference', async () => {
    const k = await openContract([
      { kind: 'rental', method: 'cash', amountCents: 50000 },
      { kind: 'deposit_in', method: 'cheque', amountCents: 300000, reference: 'CHQ 1' },
      { kind: 'deposit_in', method: 'cash', amountCents: 100000 },
    ]);
    await manager.post(`/api/contracts/${k.id}/payments`).set(CSRF).set('Idempotency-Key', randomUUID()).send({ kind: 'deposit_out', method: 'cash', amountCents: 100000 }).expect(201);
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({ branchId: cas, category: 'washing', amountCents: 10000, method: 'cash' }).expect(201);
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({ branchId: cas, category: 'repair', amountCents: 90000, method: 'transfer' }).expect(201);
    const day = (await employee.get(`/api/cash/day?branchId=${cas}`).expect(200)).body;
    expect(day.expectedCashCents).toBe(50000 + 100000 - 100000 - 10000);
    expect(day.totals.depositIn).toMatchObject({ cheque: 300000, cash: 100000 });
    expect(day.totals.expenses).toMatchObject({ cash: 10000, transfer: 90000 });
    expect(day.movements).toHaveLength(6);
    await employee.get(`/api/cash/day?branchId=${rak}`).expect(403);

    await employee.post('/api/cash/close').set(CSRF).send({ branchId: cas, date: today(), countedCashCents: 40000 }).expect(403); // cash.close: manager / delegated
    await manager.post('/api/cash/close').set(CSRF).send({ branchId: cas, date: today(), countedCashCents: 39000 }).expect(400); // difference needs a reason
    const c = (await manager.post('/api/cash/close').set(CSRF).send({ branchId: cas, date: today(), countedCashCents: 39000, notes: 'Pièce de 10 DH manquante' }).expect(201)).body;
    expect(c).toEqual({ expectedCashCents: 40000, differenceCents: -1000 });
    await manager.post('/api/cash/close').set(CSRF).send({ branchId: cas, date: today(), countedCashCents: 40000 }).expect(409);
    await manager.post('/api/cash/close').set(CSRF).send({ branchId: cas, date: at(2).slice(0, 10), countedCashCents: 0 }).expect(400);
    // A movement after the closing is visible as a change since the closing.
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({ branchId: cas, category: 'parking', amountCents: 500, method: 'cash' }).expect(201);
    const after = (await employee.get(`/api/cash/day?branchId=${cas}`).expect(200)).body;
    expect(after.closing).toMatchObject({ countedCashCents: 39000, differenceCents: -1000, changedSince: true });
    expect((await employee.get('/api/cash/closings').expect(200)).body.items).toHaveLength(1);
    await expect(ctx.pool.query('UPDATE cash_closings SET counted_cash_cents = 0')).rejects.toThrow(/append-only/);
  });
});

describe('maintenance by km and date (BR-16)', () => {
  it('BOUNDARY delegated maintenance authorisation remains scoped after replay and revocation',async()=>{
    const actor=(await ctx.pool.query("SELECT id FROM users WHERE email='e@example.test'")).rows[0].id;
    const mgr=(await ctx.pool.query("SELECT id FROM users WHERE email='m@example.test'")).rows[0].id;
    await ctx.pool.query("INSERT INTO user_permission_grants(user_id,permission_code,granted_by) VALUES($1,'vehicles.maintenance',$2)",[actor,mgr]);
    const other=await readyVehicle(rak,'99992-أ-1');
    const key=randomUUID(),body={item:'brakes',doneOn:today(),km:1000,costCents:10000,paidWith:'cash'};
    const path=(id:string)=>'/api/maintenance/vehicles/'+id;
    const send=(agent:TestAgent,id:string,k=key)=>agent.post(path(id)+'/records').set(CSRF).set('Idempotency-Key',k).send(body);
    const first=(await send(employee,car).expect(201)).body;
    expect((await send(employee,car).expect(200)).body.id).toBe(first.id);
    const rec=path(car)+'/operations/'+key;
    expect((await employee.get(rec).expect(200)).body.id).toBe(first.id);
    await send(employee,other,randomUUID()).expect(404);
    await employee.get(path(other)+'/operations/'+key).expect(404);
    await manager.get(rec).expect(404);
    await send(manager,car).expect(409);
    await ctx.pool.query('DELETE FROM user_permission_grants WHERE user_id=$1 AND permission_code=$2',[actor,'vehicles.maintenance']);
    await send(employee,car).expect(403);
    await employee.get(rec).expect(403);
    expect((await ctx.pool.query('SELECT count(*)::int n FROM maintenance_records')).rows[0].n).toBe(1);
    expect((await ctx.pool.query('SELECT count(*)::int n,sum(amount_cents)::int total FROM expenses')).rows[0]).toEqual({n:1,total:10000});
    expect(await auditRows(ctx.pool,'maintenance.record')).toHaveLength(1);
  });
  it('BOUNDARY audit insert failure rolls back expense, record, plan and key atomically',async()=>{
    const endpoint='/api/maintenance/vehicles/'+car;
    const plan=(await manager.post(endpoint+'/plans').set(CSRF).send({item:'oil_change',intervalKm:10000,lastDoneKm:0}).expect(201)).body.id;
    const key=randomUUID(),body={planId:plan,item:'oil_change',doneOn:today(),km:1000,costCents:10000,paidWith:'cash'};
    const send=()=>manager.post(endpoint+'/records').set(CSRF).set('Idempotency-Key',key).send(body);
    // Fault injection in disposable test DB only, after all money and plan writes.
    await ctx.pool.query("CREATE FUNCTION test_reject_maintenance_audit() RETURNS trigger LANGUAGE plpgsql AS $fault$ BEGIN IF NEW.action='maintenance.record' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $fault$");
    await ctx.pool.query('CREATE TRIGGER test_audit_failure BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION test_reject_maintenance_audit()');
    try{
      await send().expect(500);
      expect((await ctx.pool.query('SELECT count(*)::int n FROM maintenance_records')).rows[0].n).toBe(0);
      expect((await ctx.pool.query('SELECT count(*)::int n FROM expenses')).rows[0].n).toBe(0);
      expect((await ctx.pool.query('SELECT last_done_km,last_done_on FROM maintenance_plans WHERE id=$1',[plan])).rows[0]).toEqual({last_done_km:0,last_done_on:null});
      await manager.get(endpoint+'/operations/'+key).expect(404);
      expect(await auditRows(ctx.pool,'maintenance.record')).toHaveLength(0);
    }finally{
      await ctx.pool.query('DROP TRIGGER test_audit_failure ON audit_logs');
      await ctx.pool.query('DROP FUNCTION test_reject_maintenance_audit()');
    }
    const first=(await send().expect(201)).body;
    expect((await send().expect(200)).body.id).toBe(first.id);
    expect((await ctx.pool.query('SELECT count(*)::int n FROM maintenance_records')).rows[0].n).toBe(1);
    expect((await ctx.pool.query('SELECT count(*)::int n,sum(amount_cents)::int total FROM expenses')).rows[0]).toEqual({n:1,total:10000});
    expect((await ctx.pool.query('SELECT last_done_km FROM maintenance_plans WHERE id=$1',[plan])).rows[0].last_done_km).toBe(1000);
    expect(await auditRows(ctx.pool,'maintenance.record')).toHaveLength(1);
  });

  it('AUDIT paid maintenance retry must not duplicate its linked expense',async()=>{
    const endpoint=`/api/maintenance/vehicles/${car}/records`;
    const key='9b6a78f4-cc8b-4f5e-9b3c-b983a65c0149';
    const body={item:'oil_change',doneOn:today(),km:1000,garage:'AUDIT garage',costCents:10000,paidWith:'cash'};
    const submit=()=>manager.post(endpoint).set(CSRF).set('Idempotency-Key',key).send(body);
    const pair=await Promise.all([submit(),submit()]);
    const records=(await manager.get(`/api/maintenance/vehicles/${car}`).expect(200)).body.records;
    const expenses=(await manager.get('/api/cash/expenses').expect(200)).body.items.filter((e:{category:string})=>e.category==='maintenance');
    console.warn('MAINTENANCE-REPLAY',JSON.stringify({statuses:pair.map(x=>x.status),records:records.length,expenses:expenses.length,amount:expenses.reduce((sum:number,e:{amountCents:number})=>sum+e.amountCents,0)}));
    expect(pair.map(x=>x.status).sort()).toEqual([200,201]);
    expect(pair[0].body.id).toBe(pair[1].body.id);
    expect(pair[0].body.expenseId).toBe(pair[1].body.expenseId);
    expect(records).toHaveLength(1);expect(expenses).toHaveLength(1);
    expect(expenses[0].amountCents).toBe(10000);
    expect(await auditRows(ctx.pool,'maintenance.record')).toHaveLength(1);
    expect((await manager.get('/api/cash/day?branchId='+cas).expect(200)).body.netCashMovementCents).toBe(-10000);
  });

  it('AUDIT maintenance replay conflict, permissions, recovery and independent equal operations',async()=>{
    const endpoint=`/api/maintenance/vehicles/${car}/records`,key=randomUUID();
    const plan=(await manager.post(`/api/maintenance/vehicles/${car}/plans`).set(CSRF).send({item:'oil_change',intervalKm:10000,lastDoneKm:0}).expect(201)).body.id;
    const body={planId:plan,item:'oil_change',doneOn:today(),km:1000,costCents:10000,paidWith:'cash'};
    const send=(k:string,b=body,agent=manager)=>agent.post(endpoint).set(CSRF).set('Idempotency-Key',k).send(b);
    await manager.post(endpoint).set(CSRF).send(body).expect(400);
    await send(key,body,employee).expect(403);
    const first=(await send(key).expect(201)).body;
    await send(key,{...body,costCents:20000}).expect(409);
    const recovery=`/api/maintenance/vehicles/${car}/operations/${key}`;
    expect((await manager.get(recovery).expect(200)).body).toEqual({id:first.id,expenseId:first.expenseId,operationId:key});
    await employee.get(recovery).expect(403);
    const other=await readyVehicle(rak,'99992-أ-1');
    await manager.post(`/api/maintenance/vehicles/${other}/records`).set(CSRF).set('Idempotency-Key',key).send({...body,planId:null}).expect(409);
    // Subsequent legitimate work with an identical amount must still be accepted.
    const second=(await send(randomUUID(),{...body,km:2000}).expect(201)).body;
    expect(second.id).not.toBe(first.id);
    expect((await send(key).expect(200)).body).toMatchObject({id:first.id,expenseId:first.expenseId,replayed:true});
    const detail=(await manager.get(`/api/maintenance/vehicles/${car}`).expect(200)).body;
    expect(detail.records).toHaveLength(2);
    expect(detail.plans[0].lastDoneKm).toBe(2000); // old replay must not reset newer plan
    expect((await ctx.pool.query("SELECT count(*)::int n,sum(amount_cents)::int total FROM expenses WHERE vehicle_id=$1",[car])).rows[0]).toEqual({n:2,total:20000});
    expect(await auditRows(ctx.pool,'maintenance.record')).toHaveLength(2);
  });
  it('AUDIT unpaid maintenance replay and rollback of linked expense on rejected work',async()=>{
    const endpoint=`/api/maintenance/vehicles/${car}/records`,key=randomUUID();
    const body={item:'brakes',doneOn:today(),km:1000,costCents:10000};
    const send=(k:string,b:object)=>manager.post(endpoint).set(CSRF).set('Idempotency-Key',k).send(b);
    const first=(await send(key,body).expect(201)).body;
    expect((await send(key,body).expect(200)).body).toMatchObject({id:first.id,expenseId:null,replayed:true});
    const badKey=randomUUID();
    await send(badKey,{...body,planId:randomUUID(),paidWith:'cash'}).expect(400);
    expect((await ctx.pool.query('SELECT count(*)::int n FROM expenses')).rows[0].n).toBe(0);
    await send(badKey,{...body,paidWith:'cash'}).expect(201);
    expect((await ctx.pool.query('SELECT count(*)::int n FROM expenses')).rows[0].n).toBe(1);
  });

  it('plans become soon/due from the vehicle mileage or the date; recording the work resets them and books the expense', async () => {
    const months = new Date(Date.now() - 7 * 30 * 86400_000).toISOString().slice(0, 10);
    const oil = (await manager.post(`/api/maintenance/vehicles/${car}/plans`).set(CSRF).send({ item: 'oil_change', intervalKm: 1500, lastDoneKm: 0 }).expect(201)).body.id;
    await manager.post(`/api/maintenance/vehicles/${car}/plans`).set(CSRF).send({ item: 'general_service', intervalMonths: 6, lastDoneOn: months }).expect(201);
    await manager.post(`/api/maintenance/vehicles/${car}/plans`).set(CSRF).send({ item: 'oil_change', intervalKm: 1000 }).expect(409);
    await manager.post(`/api/maintenance/vehicles/${car}/plans`).set(CSRF).send({ item: 'brakes' }).expect(400);
    await employee.post(`/api/maintenance/vehicles/${car}/plans`).set(CSRF).send({ item: 'tyres', intervalKm: 40000 }).expect(403);
    expect((await employee.get('/api/maintenance/summary').expect(200)).body).toEqual({ due: 1, soon: 1 });
    const due = (await employee.get('/api/maintenance/due').expect(200)).body.items;
    expect(due.map((p: { item: string; status: string }) => [p.item, p.status])).toEqual([['general_service', 'due'], ['oil_change', 'soon']]);
    expect(due[1].kmLeft).toBe(500);

    await manager.post(`/api/maintenance/vehicles/${car}/records`).set(CSRF).set('Idempotency-Key',randomUUID()).send({ planId: oil, item: 'oil_change', doneOn: at(1).slice(0, 10), km: 1000 }).expect(400); // future
    await manager.post(`/api/maintenance/vehicles/${car}/records`).set(CSRF).set('Idempotency-Key',randomUUID()).send({ planId: oil, item: 'oil_change', doneOn: today(), km: 1000, garage: 'Garage Démo', costCents: 40000, paidWith: 'cash' }).expect(201);
    const v = (await employee.get(`/api/maintenance/vehicles/${car}`).expect(200)).body;
    expect(v.plans.find((p: { item: string }) => p.item === 'oil_change')).toMatchObject({ status: 'ok', nextKm: 2500, kmLeft: 1500 });
    expect(v.records[0]).toMatchObject({ item: 'oil_change', km: 1000, garage: 'Garage Démo', costCents: 40000 });
    expect(v.records[0].expenseId).toBeTruthy();
    const exp = (await manager.get('/api/cash/expenses').expect(200)).body.items;
    expect(exp[0]).toMatchObject({ category: 'maintenance', amountCents: 40000, method: 'cash', vehicle: { id: car } });
    expect((await employee.get('/api/maintenance/summary').expect(200)).body).toEqual({ due: 1, soon: 0 });
    await expect(ctx.pool.query('DELETE FROM maintenance_records')).rejects.toThrow(/append-only/);
  });
});

describe('WhatsApp reminders (wa.me, sent by a person — D-016)', () => {
  it('prepares the message in the customer language with a wa.me link; only a person confirms it was sent', async () => {
    await ctx.pool.query(`UPDATE customers SET licence_expiry = (now() + interval '1 day')::date WHERE id = $1`, [client]);
    const r = (await employee.post('/api/reservations').set(CSRF).send({ customerId: client, vehicleId: car, start: at(1, 9), end: at(4, 9) }).expect(201)).body.reservation;
    const items = (await employee.get('/api/reminders').expect(200)).body.items;
    const pickup = items.find((x: { kind: string }) => x.kind === 'pickup');
    expect(pickup.text).toMatch(/^مرحباً Client Démo، Location Démo/);
    expect(pickup.link.startsWith('https://wa.me/212600000001?text=')).toBe(true);
    expect(decodeURIComponent(pickup.link.split('text=')[1])).toBe(pickup.text);
    expect(pickup.lastSentAt).toBeNull();
    expect(items.find((x: { kind: string }) => x.kind === 'customer_document').text).toMatch(/رخصة السياقة/);
    await employee.post('/api/reminders/sent').set(CSRF).send({ kind: 'pickup', refId: r.id }).expect(201);
    expect((await employee.get('/api/reminders').expect(200)).body.items.find((x: { kind: string }) => x.kind === 'pickup').lastSentAt).toBeTruthy();
    expect(await auditRows(ctx.pool, 'reminder.sent')).toHaveLength(1);
    // Another branch's booking cannot be marked.
    const rakCar = await readyVehicle(rak, '99992-أ-1');
    const rr = (await manager.post('/api/reservations').set(CSRF).send({ customerId: client, vehicleId: rakCar, start: at(1, 9), end: at(2, 9) }).expect(201)).body.reservation;
    await employee.post('/api/reminders/sent').set(CSRF).send({ kind: 'pickup', refId: rr.id }).expect(404);
  });
});

describe('reports', () => {
  it('BOUNDARY RC20 direct CSV denies ungranted roles and scopes delegated exports',async()=>{
    const actor=(await ctx.pool.query("SELECT id FROM users WHERE email='e@example.test'")).rows[0].id;
    const mgr=(await ctx.pool.query("SELECT id FROM users WHERE email='m@example.test'")).rows[0].id;
    const q='from='+today()+'&to='+today();
    await employee.get('/api/reports/export.csv?type=payments&'+q).expect(403);
    await employee.get('/api/reports/export.csv?type=expenses&'+q).expect(403);
    for(const [branchId,supplier,amountCents] of [[cas,'AUDIT CAS ONLY',10000],[rak,'AUDIT RAK PRIVATE',20000]] as const)
      await manager.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({branchId,supplier,amountCents,category:'fuel',method:'cash'}).expect(201);
    await ctx.pool.query("INSERT INTO user_permission_grants(user_id,permission_code,granted_by) VALUES($1,'reports.read',$2)",[actor,mgr]);
    const csv=(await employee.get('/api/reports/export.csv?type=expenses&'+q).expect(200)).text;
    expect(csv).toContain('AUDIT CAS ONLY');expect(csv).not.toContain('AUDIT RAK PRIVATE');
    const summary=(await employee.get('/api/reports/summary?'+q).expect(200)).body;
    expect(summary.expenses.totalCents).toBe(10000);
    await employee.get('/api/reports/export.csv?type=expenses&'+q+'&branchId='+rak).expect(403);
    await employee.get('/api/reports/export.csv?type=payments&'+q+'&branchId='+rak).expect(403);
    await employee.get('/api/reports/summary?'+q+'&branchId='+rak).expect(403);
  });

  it('income = rent paid + deposits kept; deposits received are not income; expenses by category; CSV for the accountant', async () => {
    const k = await openContract([
      { kind: 'rental', method: 'cash', amountCents: 50000 },
      { kind: 'rental', method: 'transfer', amountCents: 40000 },
      { kind: 'deposit_in', method: 'cheque', amountCents: 300000 },
    ]);
    await manager.post(`/api/contracts/${k.id}/payments`).set(CSRF).set('Idempotency-Key', randomUUID()).send({ kind: 'deposit_kept', method: 'cheque', amountCents: 20000, reason: 'Rayure' }).expect(201);
    await employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',randomUUID()).send({ branchId: cas, category: 'fuel', amountCents: 15000, method: 'cash', supplier: '=HYPERLINK("x")' }).expect(201);
    const q = `from=${today()}&to=${today()}`;
    await employee.get(`/api/reports/summary?${q}`).expect(403);
    const s = (await manager.get(`/api/reports/summary?${q}`).expect(200)).body;
    expect(s.income).toEqual({ rentalByMethod: { cash: 50000, transfer: 40000 }, rentalCents: 90000, depositKeptCents: 20000, totalCents: 110000 });
    expect(s.deposits).toMatchObject({ receivedCents: 300000, keptCents: 20000 });
    expect(s.expenses).toEqual({ byCategory: { fuel: 15000 }, totalCents: 15000 });
    expect(s.resultCents).toBe(95000);
    expect(s.contracts).toMatchObject({ count: 1, outstandingCents: 90000 - 90000 + (s.contracts.billedCents - 90000) });
    expect(s.fleet[0].utilisation).toBeGreaterThan(0);
    const csv = await manager.get(`/api/reports/export.csv?type=expenses&${q}`).expect(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text.charCodeAt(0)).toBe(0xfeff);
    expect(csv.text).toContain(`"'=HYPERLINK(""x"")"`);
    const pays = await manager.get(`/api/reports/export.csv?type=payments&${q}`).expect(200);
    expect(pays.text.split('\r\n').filter(Boolean)).toHaveLength(1 + 4);
    expect(csvCell('-2+3')).toBe("'-2+3");
  });
});

describe('home screen, vehicle first (fleet overview)', () => {
  it('gives each vehicle in scope: who has it and until when, next booking, documents, maintenance, km and fuel', async () => {
    const other = await readyVehicle(rak, '99992-ب-1'); // Marrakech: never shown to the Casablanca employee
    const spare = await readyVehicle(cas, '99993-أ-1');
    const past = new Date(Date.now() - 3 * 86400_000).toISOString().slice(0, 10);
    await manager.post(`/api/vehicles/${spare}/documents`).set(CSRF).send({ docType: 'insurance', expiryDate: past }).expect(201);
    await manager.post(`/api/maintenance/vehicles/${spare}/plans`).set(CSRF).send({ item: 'oil_change', intervalKm: 1000, lastDoneKm: 0 }).expect(201);
    const k = await openContract();
    const next = (await employee.post('/api/reservations').set(CSRF).send({ customerId: client, vehicleId: spare, start: at(4), end: at(6) }).expect(201)).body.reservation;

    const emp = (await employee.get('/api/fleet/overview').expect(200)).body;
    expect(emp.items.map((v: { id: string }) => v.id).sort()).toEqual([car, spare].sort());
    expect(emp.items.some((v: { id: string }) => v.id === other)).toBe(false);
    expect(emp.counts).toMatchObject({ rented: 1, available: 1 });
    const rented = emp.items.find((v: { id: string }) => v.id === car);
    expect(rented).toMatchObject({ status: 'rented', mileageKm: 1000, fuelEighths: 8, contract: { id: k.id, customer: 'Client Démo', late: false }, branch: { name: 'Casablanca' } });
    const s = emp.items.find((v: { id: string }) => v.id === spare);
    expect(s).toMatchObject({ needsAttention: true, documents: { alert: 'expired', nextType: 'insurance', nextExpiry: past }, maintenance: { status: 'due', due: 1 }, nextReservation: { id: next.id, customer: 'Client Démo' } });
    expect(emp.items[0].id).toBe(spare); // needs attention first
    expect(emp.attention).toBe(1);

    expect((await manager.get('/api/fleet/overview').expect(200)).body.total).toBe(3);
  });
});

it('AUDIT RC-expense same operation retry must not post twice', async () => {
  const key=randomUUID();
  const body={branchId:cas,vehicleId:car,category:'fuel',amountCents:10000,method:'cash',supplier:'TEST station'};
  const send=()=>employee.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',key).send(body);
  const responses=await Promise.all([send(),send()]);
  const ledger=(await ctx.pool.query("SELECT count(*)::int n,coalesce(sum(amount_cents),0)::int total FROM expenses WHERE branch_id=$1 AND kind='expense'",[cas])).rows[0];
  const audit=await auditRows(ctx.pool,'expense.create');
  const cash=(await manager.get('/api/cash/day?branchId='+cas).expect(200)).body;
  console.warn(JSON.stringify({id:'RC-expense-replay',statuses:responses.map(x=>x.status).sort(),ledger,auditCount:audit.length,netCashMovementCents:cash.netCashMovementCents}));
  expect(ledger).toEqual({n:1,total:10000});
  expect(audit).toHaveLength(1);
  expect(cash.netCashMovementCents).toBe(-10000);
});

it('AUDIT expense key lookup, conflict, cross-branch and actor scope, distinct equal expenses',async()=>{
  const key=randomUUID(),body={branchId:cas,category:'fuel',amountCents:10000,method:'cash',supplier:'TEST station'};
  const send=(id:string,b=body,agent=employee)=>agent.post('/api/cash/expenses').set(CSRF).set('Idempotency-Key',id).send(b);
  await employee.post('/api/cash/expenses').set(CSRF).send(body).expect(400);
  const first=(await send(key).expect(201)).body;
  expect((await send(key).expect(200)).body).toMatchObject({id:first.id,replayed:true});
  await send(key,{...body,amountCents:20000}).expect(409);
  await send(key,{...body,branchId:rak}).expect(403);
  await send(key,body,manager).expect(409);
  const endpoint='/api/cash/expenses/operations/'+key+'?branchId='+cas;
  expect((await employee.get(endpoint).expect(200)).body).toEqual({id:first.id,operationId:key});
  await manager.get(endpoint).expect(404);
  await employee.get('/api/cash/expenses/operations/'+key+'?branchId='+rak).expect(403);
  await send(randomUUID()).expect(201);
  expect((await ctx.pool.query("SELECT count(*)::int n,sum(amount_cents)::int total FROM expenses WHERE branch_id=$1",[cas])).rows[0]).toEqual({n:2,total:20000});
  expect(await auditRows(ctx.pool,'expense.create')).toHaveLength(2);
});
