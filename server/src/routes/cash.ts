import { createHash } from 'node:crypto';
import express, { Router } from 'express';
import { z } from 'zod';
import { withTransaction, type Db, type Queryable } from '../db/pool.js';
import { AppError, notFound } from '../http/errors.js';
import { parseBody, parseParams, parseQuery } from '../http/validate.js';
import { auditContext, recordAudit } from '../audit/audit.js';
import { requirePermission } from '../auth/middleware.js';
import type { ResolvedSession } from '../auth/sessions.js';
import type { AppConfig } from '../config.js';
import { assertBranchInScope, branchFilter } from '../domain/scope.js';
import { ALLOWED_TYPES, type FileStorage } from '../storage/storage.js';
import { sendStoredFile, storeUpload } from '../storage/files.js';

const TZ = 'Africa/Casablanca';
export const EXPENSE_CATEGORIES = ['fuel', 'washing', 'maintenance', 'repair', 'tyres', 'insurance', 'tax', 'parking', 'rent', 'salary', 'office', 'other'] as const;
const METHODS = ['cash', 'transfer', 'cheque', 'card'] as const;
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD');
const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

const ExpenseBody = z
  .object({
    branchId: z.uuid(),
    vehicleId: z.uuid().nullish(),
    category: z.enum(EXPENSE_CATEGORIES),
    amountCents: z.number().int().min(1).max(10_000_000_000),
    method: z.enum(METHODS),
    spentOn: isoDate.optional(),
    supplier: optText(120),
    reference: optText(80),
    notes: optText(1000),
    receiptFileId: z.uuid().nullish(),
  })
  .strict();

/** Inserts an expense (used by the expenses API and by maintenance records paid on the spot). */
export async function insertExpense(tx: Queryable, auth: ResolvedSession, b: z.infer<typeof ExpenseBody>, operation: { id: string; hash: string } | null = null): Promise<string> {
  assertBranchInScope(auth, b.branchId);
  if (b.vehicleId) {
    const v = await tx.query<{ branch_id: string }>('SELECT branch_id FROM vehicles WHERE id = $1', [b.vehicleId]);
    if (!v.rows[0]) throw new AppError(400, 'validation_failed', 'Unknown vehicle', [{ path: 'vehicleId', message: 'Unknown vehicle' }]);
    assertBranchInScope(auth, v.rows[0].branch_id);
  }
  // The user must have uploaded the bytes through the receipt endpoint. File-level uploaded_by
  // identifies only the FIRST uploader of a deduplicated blob, so it is not an access grant.
  // A customer scan or another person's private file ID never acquires receipt rights by itself.
  if (b.receiptFileId) {
    const own = await tx.query('SELECT 1 FROM expense_receipt_upload_claims WHERE file_id = $1 AND uploaded_by = $2', [b.receiptFileId, auth.user.id]);
    if (!own.rowCount) throw new AppError(400, 'validation_failed', 'Unknown receipt', [{ path: 'receiptFileId', message: 'Unknown receipt' }]);
  }
  const future = await tx.query<{ f: boolean }>(`SELECT coalesce($1::date, (now() AT TIME ZONE '${TZ}')::date) > (now() AT TIME ZONE '${TZ}')::date AS f`, [b.spentOn ?? null]);
  if (future.rows[0]!.f) throw new AppError(400, 'validation_failed', 'An expense cannot be in the future', [{ path: 'spentOn', message: 'Future date' }]);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO expenses (branch_id, vehicle_id, category, amount_cents, method, spent_on, supplier, reference, notes, receipt_file_id, created_by, operation_id, operation_hash)
     VALUES ($1, $2, $3, $4, $5, coalesce($6::date, (now() AT TIME ZONE '${TZ}')::date), $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
    [b.branchId, b.vehicleId ?? null, b.category, b.amountCents, b.method, b.spentOn ?? null, b.supplier, b.reference, b.notes, b.receiptFileId ?? null, auth.user.id, operation?.id ?? null, operation?.hash ?? null],
  );
  return rows[0]!.id;
}

/** Everything that moved money in one branch on one (Casablanca) day, from the two ledgers. */
export async function dayTotals(db: Queryable, branchId: string, date: string) {
  // One statement snapshot: the day's rows and carry cannot observe different ledger versions.
  const { rows: [snapshot] } = await db.query<{
    pays: Array<{ id:string; kind:string; method:string; amount_cents:string; created_at:string; orig_kind:string|null; reference:string|null; contract_number:string; by:string|null }>;
    exps: Array<{ id:string; kind:string; method:string; amount_cents:string; created_at:string; category:string; orig_category:string|null; supplier:string|null; by:string|null }>;
    adjustments: Array<{ id:string; kind:string; signed_cents:string; created_at:string; reason:string; by:string|null }>;
    opening: { amount_cents:string; reason:string; opened_at:string; by:string; business_date:string } | null;
    prior: string;
    ledger_revision: string;
  }>(`
    WITH anchor AS (
      SELECT o.amount_cents::text, o.reason, o.opened_at, o.business_date, u.full_name AS by
        FROM cash_openings o JOIN users u ON u.id=o.opened_by
       WHERE o.branch_id=$1 AND o.business_date <= $2::date
       ORDER BY o.business_date DESC LIMIT 1
    ), p_day AS (
      SELECT p.id,p.kind,p.method,p.amount_cents::text,p.created_at,o.kind AS orig_kind,p.reference,k.number AS contract_number,u.full_name AS by
        FROM payments p LEFT JOIN payments o ON o.id=p.reverses_id JOIN contracts k ON k.id=p.contract_id LEFT JOIN users u ON u.id=p.created_by
       WHERE p.branch_id=$1 AND p.created_at >= ($2::date::timestamp AT TIME ZONE '${TZ}') AND p.created_at < (($2::date+1)::timestamp AT TIME ZONE '${TZ}')
    ), e_day AS (
      SELECT e.id,e.kind,e.method,e.amount_cents::text,e.created_at,e.category,o.category AS orig_category,e.supplier,u.full_name AS by
        FROM expenses e LEFT JOIN expenses o ON o.id=e.reverses_id LEFT JOIN users u ON u.id=e.created_by
       WHERE e.branch_id=$1 AND e.spent_on=$2::date
    ), a_day AS (
      SELECT a.id,a.kind,a.signed_cents::text,a.created_at,a.reason,u.full_name AS by FROM cash_adjustments a JOIN users u ON u.id=a.created_by
       WHERE a.branch_id=$1 AND a.business_date=$2::date
    ), prior_movements AS (
      SELECT COALESCE(sum(p.amount_cents * (CASE WHEN p.kind='reversal' THEN -1 ELSE 1 END) *
        (CASE COALESCE(o.kind,p.kind) WHEN 'rental' THEN 1 WHEN 'deposit_in' THEN 1 WHEN 'deposit_out' THEN -1 WHEN 'rental_refund' THEN -1 ELSE 0 END)),0) AS amount
        FROM payments p LEFT JOIN payments o ON o.id=p.reverses_id CROSS JOIN anchor a
       WHERE p.branch_id=$1 AND p.method='cash' AND p.created_at >= (a.business_date::timestamp AT TIME ZONE '${TZ}') AND p.created_at < ($2::date::timestamp AT TIME ZONE '${TZ}')
      UNION ALL
      SELECT COALESCE(sum(e.amount_cents * CASE WHEN e.kind='reversal' THEN 1 ELSE -1 END),0)
        FROM expenses e CROSS JOIN anchor a WHERE e.branch_id=$1 AND e.method='cash' AND e.spent_on>=a.business_date AND e.spent_on<$2::date
      UNION ALL
      SELECT COALESCE(sum(c.signed_cents),0) FROM cash_adjustments c CROSS JOIN anchor a
       WHERE c.branch_id=$1 AND c.business_date>=a.business_date AND c.business_date<$2::date
    )
    SELECT COALESCE((SELECT json_agg(p_day) FROM p_day),'[]'::json) AS pays,
           COALESCE((SELECT json_agg(e_day) FROM e_day),'[]'::json) AS exps,
           COALESCE((SELECT json_agg(a_day) FROM a_day),'[]'::json) AS adjustments,
           (SELECT row_to_json(a) FROM anchor a) AS opening,
           (SELECT COALESCE(sum(amount),0)::text FROM prior_movements) AS prior,
           concat_ws(':', COALESCE((SELECT business_date::text FROM anchor),'unknown'), COALESCE((SELECT amount_cents FROM anchor),'unknown'),
             (SELECT count(*) FROM payments p WHERE p.branch_id=$1 AND p.method='cash' AND p.created_at >= (COALESCE((SELECT business_date FROM anchor),$2::date)::timestamp AT TIME ZONE '${TZ}') AND p.created_at < (($2::date+1)::timestamp AT TIME ZONE '${TZ}')),
             (SELECT count(*) FROM expenses e WHERE e.branch_id=$1 AND e.method='cash' AND e.spent_on>=COALESCE((SELECT business_date FROM anchor),$2::date) AND e.spent_on<=$2::date),
             (SELECT count(*) FROM cash_adjustments c WHERE c.branch_id=$1 AND c.business_date>=COALESCE((SELECT business_date FROM anchor),$2::date) AND c.business_date<=$2::date)) AS ledger_revision
  `, [branchId,date]);
  if (!snapshot) throw new Error('Cash snapshot missing');
  const zero = () => Object.fromEntries(METHODS.map((m) => [m, 0])) as Record<(typeof METHODS)[number], number>;
  const t = { rental: zero(), depositIn: zero(), depositOut: zero(), depositKept: zero(), expenses: zero() };
  // Effect of each movement on the till (cash only). A kept deposit stays in the till: no cash moves.
  // RC-03: a rental refund is rental money handed back: it leaves the till and lowers the rental total.
  const cashEffect: Record<string, number> = { rental: 1, deposit_in: 1, deposit_out: -1, deposit_kept: 0, rental_refund: -1 };
  // Direction of the money for the business, whatever the method (cash, cheque, card, transfer):
  // +1 received, -1 paid out, 0 internal (a kept deposit). A reversal flips it. The till only uses cashEffect.
  const moneyDirection: Record<string, number> = { rental: 1, deposit_in: 1, deposit_out: -1, deposit_kept: 0, rental_refund: -1 };
  let expectedCash = 0;
  const movements: Array<{ at: Date; source: 'payment' | 'expense' | 'adjustment'; kind: string; method: string; amountCents: number; signedCashCents: number; direction: number; label: string | null; by: string | null }> = [];
  for (const p of snapshot.pays) {
    const amount = Number(p.amount_cents);
    const base = p.kind === 'reversal' ? p.orig_kind! : p.kind;
    const sign = p.kind === 'reversal' ? -1 : 1;
    const bucket = base === 'rental' || base === 'rental_refund' ? t.rental : base === 'deposit_in' ? t.depositIn : base === 'deposit_out' ? t.depositOut : t.depositKept;
    bucket[p.method as keyof typeof bucket] += (base === 'rental_refund' ? -1 : 1) * sign * amount;
    const cash = p.method === 'cash' ? sign * (cashEffect[base] ?? 0) * amount : 0;
    expectedCash += cash;
    movements.push({ at: new Date(p.created_at), source: 'payment', kind: p.kind === 'reversal' ? `reversal:${base}` : base, method: p.method, amountCents: amount, signedCashCents: cash, direction: sign * (moneyDirection[base] ?? 0) || 0, label: `C-${String(p.contract_number).padStart(5, '0')}`, by: p.by });
  }
  for (const e of snapshot.exps) {
    const amount = Number(e.amount_cents);
    const sign = e.kind === 'reversal' ? -1 : 1;
    t.expenses[e.method as keyof typeof t.expenses] += sign * amount;
    const cash = e.method === 'cash' ? -sign * amount : 0;
    expectedCash += cash;
    movements.push({ at: new Date(e.created_at), source: 'expense', kind: e.kind === 'reversal' ? 'reversal:expense' : `expense:${e.category}`, method: e.method, amountCents: amount, signedCashCents: cash, direction: -sign, label: e.supplier, by: e.by });
  }
  const adjustments = snapshot.adjustments.map(a => ({ id:a.id, kind:a.kind, signedCents:Number(a.signed_cents), at:new Date(a.created_at), reason:a.reason, by:a.by }));
  const netAdjustmentsCents = adjustments.reduce((sum,a)=>sum+a.signedCents,0);
  movements.sort((a,b)=>a.at.getTime()-b.at.getTime());
  const anchor = snapshot.opening;
  const openingCashCents = anchor ? Number(anchor.amount_cents)+Number(snapshot.prior) : null;
  const expectedCashCents = (openingCashCents ?? 0)+expectedCash+netAdjustmentsCents;
  if (![expectedCashCents, expectedCash, netAdjustmentsCents, openingCashCents ?? 0].every(Number.isSafeInteger)) throw new Error('Cash amount exceeds safe integer range');
  // The three source ledgers are append-only. Their per-source counts cannot return to an
  // older revision even when two new entries cancel monetarily. No PII in the revision.
  const ledgerRevision = createHash('sha256').update(JSON.stringify([branchId,date,snapshot.ledger_revision])).digest('hex');
  return { ledgerRevision, totals:t, openingCashCents, balanceKnown:anchor !== null, openingSource:anchor ? (anchor.business_date===date?'initial':'carried') : 'unknown', opening:anchor ? { amountCents:Number(anchor.amount_cents), reason:anchor.reason, at:anchor.opened_at, by:anchor.by, date:anchor.business_date } : null, netCashMovementCents:expectedCash, netAdjustmentsCents, expectedCashCents, movements, adjustments };

}

export function cashRouter(db: Db, config: AppConfig, storage: FileStorage): Router {
  const r = Router();
  const raw = express.raw({ type: () => true, limit: config.maxUploadBytes });

  /* ---------- expenses ---------- */
  r.get('/expenses', requirePermission(db, 'cash.read'), async (req, res) => {
    const q = parseQuery(z.object({ from: isoDate.optional(), to: isoDate.optional(), branchId: z.uuid().optional(), vehicleId: z.uuid().optional() }), req);
    const params: unknown[] = [];
    const where = [branchFilter(res.locals.auth!, 'e.branch_id', params)];
    if (q.from) {
      params.push(q.from);
      where.push(`e.spent_on >= $${params.length}`);
    }
    if (q.to) {
      params.push(q.to);
      where.push(`e.spent_on <= $${params.length}`);
    }
    if (q.branchId) {
      params.push(q.branchId);
      where.push(`e.branch_id = $${params.length}`);
    }
    if (q.vehicleId) {
      params.push(q.vehicleId);
      where.push(`e.vehicle_id = $${params.length}`);
    }
    const { rows } = await db.query(
      `SELECT e.*, e.spent_on::text AS spent_on_s, b.name AS branch_name, v.plate, u.full_name AS by,
              (SELECT x.id FROM expenses x WHERE x.reverses_id = e.id) AS reversed_by
         FROM expenses e JOIN branches b ON b.id = e.branch_id LEFT JOIN vehicles v ON v.id = e.vehicle_id LEFT JOIN users u ON u.id = e.created_by
        WHERE ${where.join(' AND ')} ORDER BY e.spent_on DESC, e.created_at DESC LIMIT 300`,
      params,
    );
    res.json({
      items: rows.map((e) => ({
        id: e.id, kind: e.kind, category: e.category, amountCents: Number(e.amount_cents), method: e.method, spentOn: e.spent_on_s,
        supplier: e.supplier, reference: e.reference, notes: e.notes, reason: e.reason, reversesId: e.reverses_id, reversedBy: e.reversed_by,
        branch: { id: e.branch_id, name: e.branch_name }, vehicle: e.vehicle_id ? { id: e.vehicle_id, plate: e.plate } : null,
        receiptFileId: e.receipt_file_id, createdAt: e.created_at, by: e.by,
      })),
    });
  });

  /** Receipt photo/PDF uploaded first; its id is then given with the expense. */
  r.post('/expenses/receipt', requirePermission(db, 'expenses.record'), raw, async (req, res) => {
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const file = await withTransaction(db, async (tx) => {
      const userId = res.locals.auth!.user.id;
      const stored = await storeUpload(tx, storage, bytes, {
        declaredType: req.get('content-type'), originalName: req.get('x-file-name'), userId, allowed: ALLOWED_TYPES,
      });
      // Same bytes may have been uploaded earlier by someone else; grant the current uploader
      // only the right to attach this content as a receipt, never access to unrelated documents.
      await tx.query(
        'INSERT INTO expense_receipt_upload_claims (file_id, uploaded_by) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [stored.id, userId],
      );
      return stored;
    });
    res.status(201).json({ fileId: file.id });
  });

  // Operation lookup is scoped to the original recorder and branch. No payload
  // or receipt contents are disclosed. It lets a browser resolve a lost response.
  r.get('/expenses/operations/:operationId', requirePermission(db, 'expenses.record'), async (req, res) => {
    const { operationId } = parseParams(z.object({ operationId: z.uuid() }), req);
    const { branchId } = parseQuery(z.object({ branchId: z.uuid() }), req);
    const auth = res.locals.auth!;
    assertBranchInScope(auth, branchId);
    const found = (await db.query('SELECT id, operation_id FROM expenses WHERE operation_id=$1 AND branch_id=$2 AND created_by=$3', [operationId, branchId, auth.user.id])).rows[0];
    if (!found) throw notFound('Expense operation not found');
    res.json({ id: found.id, operationId: found.operation_id });
  });

  r.post('/expenses', requirePermission(db, 'expenses.record'), async (req, res) => {
    const b = parseBody(ExpenseBody, req);
    const auth = res.locals.auth!;
    assertBranchInScope(auth, b.branchId);
    const key = z.uuid().safeParse(req.get('Idempotency-Key'));
    if (!key.success) throw new AppError(400, 'payment_operation_required', 'Reload the application before recording an expense');
    const operationId = key.data.toLowerCase();
    // Hash the validated, normalized request, including the requested date
    // (null is intentionally distinct from an explicit date, even across midnight).
    const hash = createHash('sha256').update(JSON.stringify([b.branchId,b.vehicleId??null,b.category,b.amountCents,b.method,b.spentOn??null,b.supplier,b.reference,b.notes,b.receiptFileId??null])).digest('hex');
    const out = await withTransaction(db, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['expense-operation:'+operationId]);
      const existing = (await tx.query('SELECT id, branch_id, created_by, operation_hash FROM expenses WHERE operation_id=$1',[operationId])).rows[0];
      if (existing) {
        if (existing.branch_id !== b.branchId || existing.created_by !== auth.user.id || existing.operation_hash !== hash)
          throw new AppError(409,'payment_operation_conflict','This operation was already recorded with different details');
        return { id: existing.id, replayed: true };
      }
      const id = await insertExpense(tx, auth, b, {id: operationId, hash});
      await recordAudit(tx, { ...auditContext(req, res), action: 'expense.create', targetType: 'branch', targetId: b.branchId, metadata: { expenseId: id, operationId, category: b.category, amountCents: b.amountCents, method: b.method } });
      return { id, replayed: false };
    });
    res.status(out.replayed ? 200 : 201).json(out);
  });

  r.post('/expenses/:id/reverse', requirePermission(db, 'payments.reverse'), async (req, res) => {
    const { id } = parseParams(z.object({ id: z.uuid() }), req);
    const { reason } = parseBody(z.object({ reason: z.string().trim().min(3).max(500) }).strict(), req);
    const auth = res.locals.auth!;
    await withTransaction(db, async (tx) => {
      const o = (await tx.query('SELECT * FROM expenses WHERE id = $1', [id])).rows[0];
      if (!o) throw notFound('Expense not found');
      assertBranchInScope(auth, o.branch_id);
      if (o.kind === 'reversal') throw new AppError(409, 'cannot_reverse_reversal', 'A correction cannot itself be reversed');
      if ((await tx.query('SELECT 1 FROM expenses WHERE reverses_id = $1', [id])).rowCount) throw new AppError(409, 'already_reversed', 'Already corrected');
      await tx.query(
        `INSERT INTO expenses (branch_id, vehicle_id, kind, category, amount_cents, method, spent_on, supplier, reference, reverses_id, reason, created_by)
         VALUES ($1, $2, 'reversal', $3, $4, $5, (now() AT TIME ZONE '${TZ}')::date, $6, $7, $8, $9, $10)`,
        [o.branch_id, o.vehicle_id, o.category, o.amount_cents, o.method, o.supplier, o.reference, id, reason, auth.user.id],
      );
      await recordAudit(tx, { ...auditContext(req, res), action: 'expense.reversal', targetType: 'branch', targetId: o.branch_id, metadata: { expenseId: id, reason } });
    });
    res.status(201).json({ ok: true });
  });

  r.get('/expenses/:id/receipt', requirePermission(db, 'cash.read'), async (req, res) => {
    const { id } = parseParams(z.object({ id: z.uuid() }), req);
    const e = (await db.query('SELECT branch_id, receipt_file_id FROM expenses WHERE id = $1', [id])).rows[0];
    if (!e || !e.receipt_file_id) throw notFound('No receipt');
    assertBranchInScope(res.locals.auth!, e.branch_id);
    const f = (await db.query('SELECT storage_key, mime_type, size_bytes FROM stored_files WHERE id = $1', [e.receipt_file_id])).rows[0];
    if (!f) throw notFound('No receipt');
    // Global content dedup can reuse a file originally uploaded for a private customer document.
    // Never disclose that first uploader's original filename in an expense receipt response.
    const receiptNames: Record<string, string> = {
      'application/pdf': 'receipt.pdf', 'image/jpeg': 'receipt.jpg',
      'image/png': 'receipt.png', 'image/webp': 'receipt.webp',
    };
    await sendStoredFile(res, storage, { ...f, original_name: receiptNames[f.mime_type] ?? 'receipt' });
  });

  /* ---------- cash of the day and closing ---------- */
  const DayQuery = z.object({ branchId: z.uuid(), date: isoDate.optional() });
  const today = async () => (await db.query<{ d: string }>(`SELECT (now() AT TIME ZONE '${TZ}')::date::text AS d`)).rows[0]!.d;

  // One lock per drawer for opening, review settings, adjustments and counts. Normal ledger writes never wait for manager presence.
  const lockCash = (tx: Queryable, branchId: string) => tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`cash-continuity:${branchId}`]);
  const review = async (qdb: Queryable, branchId: string, date: string) => {
    const {rows:[v]} = await qdb.query(`WITH setting AS (
      SELECT cadence,business_date FROM cash_review_settings WHERE branch_id=$1 AND business_date<=$2::date ORDER BY business_date DESC,id DESC LIMIT 1
    ), last_count AS (
      SELECT c.id,c.business_date,c.counted_cash_cents,c.expected_cash_cents,c.difference_cents,c.closed_at,c.closed_by,c.balance_known,c.supersedes_id FROM cash_closings c WHERE c.branch_id=$1 AND c.business_date<=$2::date AND NOT EXISTS(SELECT 1 FROM cash_closings n WHERE n.supersedes_id=c.id) ORDER BY c.business_date DESC LIMIT 1
    ), anchor AS (SELECT max(business_date) AS business_date FROM cash_openings WHERE branch_id=$1 AND business_date<=$2::date),
    basis AS (SELECT COALESCE((SELECT cadence FROM setting),'daily') AS cadence,
      COALESCE(GREATEST((SELECT business_date FROM anchor),(SELECT business_date FROM last_count)),(SELECT business_date FROM setting)) AS since)
    SELECT cadence, CASE cadence WHEN 'daily' THEN (since+1)::text WHEN 'weekly' THEN (since+7)::text WHEN 'monthly' THEN (since+interval '1 month')::date::text ELSE NULL END AS due,
      (SELECT row_to_json(c) FROM last_count c) AS last_count,
      EXISTS(SELECT 1 FROM cash_adjustments a JOIN last_count c ON a.closing_id=c.id) AS adjusted FROM basis`,[branchId,date]);
    return { cadence:v.cadence, nextReviewDate:v.due, reviewDue:v.cadence!=='manual' && (!v.due || v.due<=date), lastCount:v.last_count ? { id:v.last_count.id, supersedesId:v.last_count.supersedes_id, adjusted:v.adjusted, date:v.last_count.business_date, countedCashCents:Number(v.last_count.counted_cash_cents), expectedCashCents:Number(v.last_count.expected_cash_cents), differenceCents:Number(v.last_count.difference_cents), balanceKnown:v.last_count.balance_known===true, at:v.last_count.closed_at } : null };
  };

  r.put('/review-settings',requirePermission(db,'cash.close'),async(req,res)=>{
    const b=parseBody(z.object({branchId:z.uuid(),cadence:z.enum(['daily','weekly','monthly','manual'])}).strict(),req);
    const auth=res.locals.auth!;
    if(auth.user.role!=='manager')throw new AppError(403,'forbidden','Only the manager can configure the review cadence');
    assertBranchInScope(auth,b.branchId);
    await withTransaction(db,async tx=>{await lockCash(tx,b.branchId);await tx.query('INSERT INTO cash_review_settings (branch_id,cadence,changed_by) VALUES ($1,$2,$3)',[b.branchId,b.cadence,auth.user.id]);await recordAudit(tx,{...auditContext(req,res),action:'cash.review_settings',targetType:'branch',targetId:b.branchId,metadata:{cadence:b.cadence}});});
    res.json({cadence:b.cadence});
  });

  r.get('/day', requirePermission(db, 'cash.read'), async (req, res) => {
    const q = parseQuery(DayQuery, req);
    assertBranchInScope(res.locals.auth!, q.branchId);
    const date = q.date ?? (await today());
    const day = await dayTotals(db, q.branchId, date);
    const schedule = await review(db,q.branchId,date);
    const closing = (await db.query(`SELECT c.*, u.full_name AS by FROM cash_closings c LEFT JOIN users u ON u.id = c.closed_by WHERE c.branch_id = $1 AND c.business_date = $2 AND NOT EXISTS(SELECT 1 FROM cash_closings n WHERE n.supersedes_id=c.id)`, [q.branchId, date])).rows[0];
    res.json({
      date,
      ...day,
      review:schedule,
      closing: closing
        ? { id:closing.id, supersedesId:closing.supersedes_id, balanceKnown:closing.balance_known===true, openingCashCents: closing.opening_cash_cents === null ? null : Number(closing.opening_cash_cents), expectedCashCents: Number(closing.expected_cash_cents), countedCashCents: Number(closing.counted_cash_cents), differenceCents: Number(closing.difference_cents), notes: closing.notes, at: closing.closed_at, by: closing.by,
            changedSince: closing.ledger_revision !== day.ledgerRevision || Number(closing.expected_cash_cents) !== day.expectedCashCents }
        : null,
    });
  });

  r.post('/open', requirePermission(db, 'cash.close'), async (req, res) => {
    const b = parseBody(z.object({ branchId: z.uuid(), date: isoDate, amountCents: z.number().int().min(0).max(10_000_000_000), reason: z.string().trim().min(3).max(500) }).strict(), req);
    const auth = res.locals.auth!;
    if (auth.user.role !== 'manager') throw new AppError(403, 'forbidden', 'Only the manager can confirm opening cash');
    assertBranchInScope(auth, b.branchId);
    if (b.date !== (await today())) throw new AppError(400, 'validation_failed', 'Only the current business day can be opened');
    await withTransaction(db, async (tx) => {
      await lockCash(tx,b.branchId);
      const current=(await tx.query<{d:string}>(`SELECT (clock_timestamp() AT TIME ZONE '${TZ}')::date::text AS d`)).rows[0]!.d;
      if (b.date!==current) throw new AppError(400,'validation_failed','Only the current business day can be opened');
      if ((await tx.query('SELECT 1 FROM cash_closings WHERE branch_id = $1 AND business_date = $2', [b.branchId, b.date])).rowCount) throw new AppError(409, 'already_closed', 'This day is already closed');
      if ((await tx.query('SELECT 1 FROM cash_openings WHERE branch_id = $1', [b.branchId])).rowCount) throw new AppError(409, 'already_opened', 'Opening cash already recorded');
      await tx.query('INSERT INTO cash_openings (branch_id, business_date, amount_cents, reason, opened_by) VALUES ($1,$2,$3,$4,$5)', [b.branchId,b.date,b.amountCents,b.reason,auth.user.id]);
      await recordAudit(tx, { ...auditContext(req,res), action:'cash.open', targetType:'branch', targetId:b.branchId, metadata:{ date:b.date, amountCents:b.amountCents, reason:b.reason } });
    });
    res.status(201).json({ openingCashCents:b.amountCents });
  });

  // Physical movements outside the commercial ledgers. A variance adjustment explicitly links to
  // a known-balance count and can be made once; never auto-correct a difference or rewrite a closing.
  r.post('/adjustments',requirePermission(db,'cash.close'),async(req,res)=>{
    const b=parseBody(z.object({id:z.uuid(),branchId:z.uuid(),kind:z.enum(['deposit','withdrawal','variance']),signedCents:z.number().int().min(-10_000_000_000).max(10_000_000_000).refine(v=>v!==0),reason:z.string().trim().min(3).max(500),closingId:z.uuid().nullish()}).strict(),req);
    const auth=res.locals.auth!;
    if(auth.user.role!=='manager')throw new AppError(403,'forbidden','Only the manager can adjust physical cash');
    assertBranchInScope(auth,b.branchId);
    if((b.kind==='variance')!==Boolean(b.closingId)||(b.kind==='deposit'&&b.signedCents<0)||(b.kind==='withdrawal'&&b.signedCents>0))throw new AppError(400,'validation_failed','Invalid adjustment');
    await withTransaction(db,async tx=>{
      await lockCash(tx,b.branchId);
      // Also serialise reuse of an id across branches without leaking another branch's data.
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`cash-adjustment:${b.id}`]);
      const date=(await tx.query<{d:string}>(`SELECT (clock_timestamp() AT TIME ZONE '${TZ}')::date::text AS d`)).rows[0]!.d;
      const existing=(await tx.query('SELECT * FROM cash_adjustments WHERE id=$1',[b.id])).rows[0];
      if(existing){if(existing.branch_id!==b.branchId||existing.kind!==b.kind||Number(existing.signed_cents)!==b.signedCents||existing.reason!==b.reason||existing.closing_id!==(b.closingId??null))throw new AppError(409,'adjustment_conflict','Adjustment id already used');return;}
      const day=await dayTotals(tx,b.branchId,date);
      if(!day.balanceKnown)throw new AppError(409,'cash_opening_unknown','Record a verified initial opening before cash adjustments');
      if(b.kind==='variance'){
        const closing=(await tx.query('SELECT id,business_date::text AS date,expected_cash_cents,difference_cents,balance_known,ledger_revision FROM cash_closings WHERE id=$1 AND branch_id=$2',[b.closingId,b.branchId])).rows[0];
        if(!closing||closing.balance_known!==true||Number(closing.difference_cents)!==b.signedCents)throw new AppError(409,'invalid_variance','Select a verified count with matching difference');
        if((await tx.query('SELECT 1 FROM cash_adjustments WHERE closing_id=$1',[b.closingId])).rowCount)throw new AppError(409,'already_adjusted','This count was already adjusted');
        const latest=(await tx.query('SELECT c.id FROM cash_closings c WHERE c.branch_id=$1 AND NOT EXISTS(SELECT 1 FROM cash_closings n WHERE n.supersedes_id=c.id) ORDER BY c.business_date DESC LIMIT 1',[b.branchId])).rows[0];
        if(latest?.id!==closing.id)throw new AppError(409,'stale_variance','Use the latest count');
        const original=await dayTotals(tx,b.branchId,closing.date);
        if(!closing.ledger_revision || original.ledgerRevision!==closing.ledger_revision || original.expectedCashCents!==Number(closing.expected_cash_cents))throw new AppError(409,'stale_variance','Movements since count changed the difference; verify again');
      }
      await tx.query('INSERT INTO cash_adjustments (id,branch_id,business_date,kind,signed_cents,reason,closing_id,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',[b.id,b.branchId,date,b.kind,b.signedCents,b.reason,b.closingId??null,auth.user.id]);
      await recordAudit(tx,{...auditContext(req,res),action:'cash.adjustment',targetType:'branch',targetId:b.branchId,metadata:{id:b.id,kind:b.kind,signedCents:b.signedCents,reason:b.reason,closingId:b.closingId??null}});
    });
    res.status(201).json({id:b.id});
  });

  r.post('/close', requirePermission(db, 'cash.close'), async (req, res) => {
    const b = parseBody(z.object({ branchId:z.uuid(), date:isoDate, countedCashCents:z.number().int().min(0).max(10_000_000_000), notes:optText(1000),
      supersedesId:z.uuid().optional(), operationId:z.uuid().optional(), observedRevision:z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict(), req);
    const auth = res.locals.auth!;
    assertBranchInScope(auth,b.branchId);
    const recount=Boolean(b.supersedesId);
    if(recount && auth.user.role!=='manager') throw new AppError(403,'forbidden','Only the manager can recount');
    if(recount && (!b.operationId || !b.observedRevision || !b.notes || b.notes.length<3)) throw new AppError(400,'validation_failed','A recount requires an operation, a fresh snapshot and a reason');
    if(!recount && b.operationId) throw new AppError(400,'validation_failed','Operation is only used for explicit recount');
    if (b.date > (await today())) throw new AppError(400,'validation_failed','A future day cannot be closed');
    const result=await withTransaction(db,async tx=>{
      await lockCash(tx,b.branchId);
      const current=(await tx.query<{d:string}>(`SELECT (clock_timestamp() AT TIME ZONE '${TZ}')::date::text AS d`)).rows[0]!.d;
      if(recount){
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`cash-recount:${b.operationId}`]);
        const previous=(await tx.query('SELECT *,business_date::text AS date FROM cash_closings WHERE id=$1',[b.operationId])).rows[0];
        if(previous){
          if(previous.branch_id!==b.branchId || previous.date!==b.date || previous.closed_by!==auth.user.id || previous.supersedes_id!==b.supersedesId || Number(previous.counted_cash_cents)!==b.countedCashCents || previous.notes!==b.notes || previous.ledger_revision!==b.observedRevision)
            throw new AppError(409,'recount_conflict','Recount operation already used');
          return {status:200,body:{expectedCashCents:Number(previous.expected_cash_cents),differenceCents:Number(previous.difference_cents),countId:previous.id,replayed:true}};
        }
        if(b.date!==current)throw new AppError(400,'validation_failed','Only the current day may be recounted');
      }
      if(b.date>current)throw new AppError(400,'validation_failed','Future count');
      const last=(await tx.query('SELECT c.id FROM cash_closings c WHERE c.branch_id=$1 AND c.business_date=$2 AND NOT EXISTS(SELECT 1 FROM cash_closings n WHERE n.supersedes_id=c.id)',[b.branchId,b.date])).rows[0];
      if(recount ? last?.id!==b.supersedesId : Boolean(last)) throw new AppError(409,recount?'stale_variance':'already_closed','Use the current count');
      const day=await dayTotals(tx,b.branchId,b.date);
      if(b.observedRevision && b.observedRevision!==day.ledgerRevision)throw new AppError(409,'stale_variance','Ledger changed; refresh and count again');
      const diff=b.countedCashCents-day.expectedCashCents;
      if(diff!==0&&!b.notes)throw new AppError(400,'validation_failed','Explain the difference');
      const {rows:[inserted]}=await tx.query(`INSERT INTO cash_closings (branch_id,business_date,expected_cash_cents,counted_cash_cents,difference_cents,totals,notes,closed_by,opening_cash_cents,balance_known,id,supersedes_id,ledger_revision,closed_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11::uuid,gen_random_uuid()),$12,$13,clock_timestamp()) RETURNING id`,
        [b.branchId,b.date,day.expectedCashCents,b.countedCashCents,diff,JSON.stringify(day.totals),b.notes,auth.user.id,day.openingCashCents,day.balanceKnown,b.operationId??null,b.supersedesId??null,day.ledgerRevision]);
      await recordAudit(tx,{...auditContext(req,res),action:'cash.close',targetType:'branch',targetId:b.branchId,metadata:{date:b.date,countId:inserted.id,supersedesId:b.supersedesId??null,openingCashCents:day.openingCashCents,netCashMovementCents:day.netCashMovementCents,netAdjustmentsCents:day.netAdjustmentsCents,balanceKnown:day.balanceKnown,expectedCashCents:day.expectedCashCents,countedCashCents:b.countedCashCents,differenceCents:diff}});
      return {status:201,body:{expectedCashCents:day.expectedCashCents,differenceCents:diff,...(recount?{countId:inserted.id,replayed:false}:{})}};
    });
    res.status(result.status).json(result.body);
  });

  r.get('/closings', requirePermission(db, 'cash.read'), async (req, res) => {
    const q = parseQuery(z.object({ branchId: z.uuid().optional() }), req);
    const params: unknown[] = [];
    const where = [branchFilter(res.locals.auth!, 'c.branch_id', params)];
    if (q.branchId) {
      params.push(q.branchId);
      where.push(`c.branch_id = $${params.length}`);
    }
    const { rows } = await db.query(
      `SELECT c.*, c.business_date::text AS d, b.name AS branch_name, u.full_name AS by FROM cash_closings c JOIN branches b ON b.id = c.branch_id
        LEFT JOIN users u ON u.id = c.closed_by WHERE ${where.join(' AND ')} ORDER BY c.business_date DESC, c.closed_at DESC, c.id DESC LIMIT 120`,
      params,
    );
    res.json({ items: rows.map((c) => ({ id: c.id, supersedesId:c.supersedes_id, date: c.d, branch: { id: c.branch_id, name: c.branch_name }, openingCashCents: c.opening_cash_cents === null ? null : Number(c.opening_cash_cents), expectedCashCents: Number(c.expected_cash_cents), countedCashCents: Number(c.counted_cash_cents), differenceCents: Number(c.difference_cents), notes: c.notes, at: c.closed_at, by: c.by })) });
  });

  return r;
}
