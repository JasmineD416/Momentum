import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { requireDivision } from '../policy';
import { assertUpdated, audit, body, fail, httpsUrl, newId, nowIso, optDate, optEmail, rev, rowsToApi, text, toApi } from '../util';
import { KINDS, MAX_INVOICE_BYTES } from './claims';

/**
 * Properties: Accounts Payable. Each bill names a service provider from the Properties contacts, so their phone, email
 * and company are on hand for follow-up. How the vendor takes payment is saved with the vendor and fills in their next bill.
 * Everything needs the "properties" division.
 */
export const payables = new Hono<AppEnv>();
payables.use('*', async (c, next) => { requireDivision(c, 'properties'); await next(); });

export const PAY_METHODS = ['Credit card', 'E-transfer', 'EFT/Wire', 'Cheque', 'Cash'] as const;
export const CARD_HOW = ['Call in', 'They send a payment link', 'Link on the invoice or email'] as const;
const MAX_FILES = 5;
const cents = z.number().int().min(0).max(100_000_000_00);
const note = (c: Context<AppEnv>, action: string, entity: string) => audit(c, action, entity, 'properties');

const payment = {
  payMethod: z.enum(['', ...PAY_METHODS]).default(''),
  cardHow: z.enum(['', ...CARD_HOW]).default(''),
  cardFeePct: z.number().min(0).max(10).nullable().default(null),
  etransferEmail: optEmail,
  bankDetails: z.enum(['', 'Yes', 'No']).default(''),
  bankDetailsWhere: text(300),
};
type Payment = { payMethod: string; cardHow: string; cardFeePct: number | null; etransferEmail: string; bankDetails: string; bankDetailsWhere: string };
/** Keeps only the details that go with the chosen method. */
const tidy = (p: Payment): Payment => ({
  payMethod: p.payMethod,
  cardHow: p.payMethod === 'Credit card' ? p.cardHow : '', cardFeePct: p.payMethod === 'Credit card' ? p.cardFeePct : null,
  etransferEmail: p.payMethod === 'E-transfer' ? p.etransferEmail : '',
  bankDetails: p.payMethod === 'EFT/Wire' ? p.bankDetails : '', bankDetailsWhere: p.payMethod === 'EFT/Wire' ? p.bankDetailsWhere : '',
});

const input = z.object({
  contactId: z.string().min(1, 'is required: choose the service provider from the Properties contacts').max(64),
  description: z.string().trim().min(1, 'is required').max(2000),
  serviceDate: optDate, propertyId: z.string().max(64).nullable().default(null), invoiceDate: optDate,
  amountCents: cents, noHst: z.boolean().default(false), hstCents: cents.default(0), depositCents: cents.nullable().default(null),
  invoiceLink: httpsUrl, status: z.enum(['Unpaid', 'Paid', 'Void']).default('Unpaid'), paidDate: optDate, comments: text(4000),
  ...payment,
}).superRefine((v, ctx) => {
  const total = v.amountCents + (v.noHst ? 0 : v.hstCents);
  if (v.depositCents !== null && v.depositCents > total) ctx.addIssue({ code: 'custom', path: ['depositCents'], message: 'can’t be more than the total' });
  if (v.status === 'Paid' && !v.paidDate) ctx.addIssue({ code: 'custom', path: ['paidDate'], message: 'is required once it’s paid' });
  if (v.payMethod === 'E-transfer' && !v.etransferEmail) ctx.addIssue({ code: 'custom', path: ['etransferEmail'], message: 'is required for e-transfer: the address the vendor confirmed' });
  if (v.payMethod === 'Credit card' && !v.cardHow) ctx.addIssue({ code: 'custom', path: ['cardHow'], message: 'is required for credit card' });
  if (v.payMethod === 'EFT/Wire' && !v.bankDetails) ctx.addIssue({ code: 'custom', path: ['bankDetails'], message: 'is required for EFT or wire' });
});

async function contactOf(db: D1Database, id: string) {
  const ct = await db.prepare("SELECT id, name, organization FROM div_contacts WHERE id = ? AND division = 'properties'").bind(id).first<{ id: string; name: string; organization: string }>();
  if (!ct) fail(400, 'Choose the service provider from the Properties contacts.');
  return ct!;
}
async function load(c: Context<AppEnv>, id: string) {
  const r = await c.env.DB.prepare('SELECT * FROM property_payables WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!r) fail(404, 'Bill not found.');
  return r!;
}
function saveVendor(db: D1Database, contactId: string, p: Payment, me: string) {
  return db.prepare(`INSERT INTO property_vendor_payment (contact_id, pay_method, card_how, card_fee_pct, etransfer_email, bank_details, bank_details_where, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (contact_id) DO UPDATE SET pay_method = excluded.pay_method, card_how = excluded.card_how, card_fee_pct = excluded.card_fee_pct,
      etransfer_email = excluded.etransfer_email, bank_details = excluded.bank_details, bank_details_where = excluded.bank_details_where, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .bind(contactId, p.payMethod, p.cardHow, p.cardFeePct, p.etransferEmail, p.bankDetails, p.bankDetailsWhere, me, nowIso());
}

payables.get('/', async c => {
  const db = c.env.DB;
  const [list, files] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT p.*, pr.name AS property_name, e.name AS entered_by_name, u.name AS updated_by_name,
        d.phone AS contact_phone, d.email AS contact_email, d.city AS contact_city, d.role AS contact_role, d.status AS contact_status
      FROM property_payables p LEFT JOIN properties pr ON pr.id = p.property_id LEFT JOIN members e ON e.id = p.entered_by LEFT JOIN members u ON u.id = p.updated_by
      LEFT JOIN div_contacts d ON d.id = p.contact_id ORDER BY p.no DESC LIMIT 5000`),
    db.prepare('SELECT id, payable_id, file_name, size FROM property_payable_files ORDER BY uploaded_at'),
  ]);
  const by = new Map<string, unknown[]>();
  for (const f of rowsToApi<{ payableId: string }>(files.results)) by.set(f.payableId, [...(by.get(f.payableId) ?? []), f]);
  return c.json({ payables: rowsToApi<Record<string, unknown>>(list.results).map(p => ({ ...p, noHst: !!p.noHst, files: by.get(String(p.id)) ?? [] })), methods: PAY_METHODS, cardHow: CARD_HOW });
});

/** A vendor's contact details and how they took payment last time, to fill in a new bill. */
payables.get('/vendor/:contactId', async c => {
  const db = c.env.DB;
  const ct = await db.prepare("SELECT id, name, organization, role, email, phone, city, notes FROM div_contacts WHERE id = ? AND division = 'properties'").bind(c.req.param('contactId')).first<Record<string, unknown>>();
  if (!ct) fail(404, 'Contact not found.');
  const pay = await db.prepare('SELECT pay_method, card_how, card_fee_pct, etransfer_email, bank_details, bank_details_where FROM property_vendor_payment WHERE contact_id = ?').bind(ct!.id).first<Record<string, unknown>>();
  const { results: props } = await db.prepare('SELECT property_id FROM contact_properties WHERE contact_id = ?').bind(ct!.id).all<{ property_id: string }>();
  return c.json({ contact: toApi(ct), payment: pay ? toApi(pay) : null, propertyIds: props.map(p => p.property_id) });
});

payables.post('/', async c => {
  const v = await body(c, input);
  const db = c.env.DB, me = c.get('member').id, t = nowIso(), id = newId();
  const ct = await contactOf(db, v.contactId);
  if (v.propertyId && !(await db.prepare('SELECT 1 FROM properties WHERE id = ?').bind(v.propertyId).first())) fail(400, 'Choose a property.');
  const p = tidy(v), hst = v.noHst ? 0 : v.hstCents;
  await db.batch([
    db.prepare(`INSERT INTO property_payables (id, no, contact_id, provider_name, provider_company, description, service_date, property_id, invoice_date, amount_cents, no_hst, hst_cents, total_cents,
        deposit_cents, invoice_link, pay_method, card_how, card_fee_pct, etransfer_email, bank_details, bank_details_where, status, paid_date, comments, entered_by, updated_by, created_at, updated_at)
      VALUES (?, (SELECT COALESCE(MAX(no), 0) + 1 FROM property_payables), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, ct.id, ct.name, ct.organization, v.description, v.serviceDate, v.propertyId, v.invoiceDate, v.amountCents, v.noHst ? 1 : 0, hst, v.amountCents + hst,
        v.depositCents, v.invoiceLink, p.payMethod, p.cardHow, p.cardFeePct, p.etransferEmail, p.bankDetails, p.bankDetailsWhere, v.status, v.status === 'Paid' ? v.paidDate : '', v.comments, me, me, t, t),
    ...(p.payMethod ? [saveVendor(db, ct.id, p, me)] : []),
  ]);
  const no = (await db.prepare('SELECT no FROM property_payables WHERE id = ?').bind(id).first<{ no: number }>())!.no;
  await note(c, 'Added bill to Accounts Payable', `No. ${no}: ${ct.name}`);
  return c.json({ id, no }, 201);
});

payables.patch('/:id', async c => {
  const v = await body(c, input.and(z.object({ rev })));
  const cur = await load(c, c.req.param('id'));
  const db = c.env.DB, me = c.get('member').id;
  const ct = await contactOf(db, v.contactId);
  if (v.propertyId && !(await db.prepare('SELECT 1 FROM properties WHERE id = ?').bind(v.propertyId).first())) fail(400, 'Choose a property.');
  const p = tidy(v), hst = v.noHst ? 0 : v.hstCents;
  const [r] = await db.batch([
    db.prepare(`UPDATE property_payables SET contact_id = ?, provider_name = ?, provider_company = ?, description = ?, service_date = ?, property_id = ?, invoice_date = ?, amount_cents = ?, no_hst = ?,
        hst_cents = ?, total_cents = ?, deposit_cents = ?, invoice_link = ?, pay_method = ?, card_how = ?, card_fee_pct = ?, etransfer_email = ?, bank_details = ?, bank_details_where = ?,
        status = ?, paid_date = ?, comments = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
      .bind(ct.id, ct.name, ct.organization, v.description, v.serviceDate, v.propertyId, v.invoiceDate, v.amountCents, v.noHst ? 1 : 0, hst, v.amountCents + hst, v.depositCents, v.invoiceLink,
        p.payMethod, p.cardHow, p.cardFeePct, p.etransferEmail, p.bankDetails, p.bankDetailsWhere, v.status, v.status === 'Paid' ? v.paidDate : '', v.comments, me, nowIso(), cur.id, v.rev),
    ...(p.payMethod ? [saveVendor(db, ct.id, p, me)] : []),
  ]);
  assertUpdated(r, 'This bill');
  await note(c, 'Changed bill in Accounts Payable', `No. ${cur.no}: ${ct.name}`);
  return c.json({ ok: true });
});

/* ---------------- Invoice files ---------------- */
payables.post('/:id/files', async c => {
  const row = await load(c, c.req.param('id'));
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) fail(400, 'The file is empty.');
  if (bytes.length > MAX_INVOICE_BYTES) fail(413, 'Invoices can be up to 8 MB.');
  const kind = KINDS.find(k => k.test(bytes));
  if (!kind) fail(415, 'Upload the invoice as a PDF or a photo (JPG, PNG, WebP or HEIC).');
  const db = c.env.DB;
  if (Number(await db.prepare('SELECT count(*) AS n FROM property_payable_files WHERE payable_id = ?').bind(row.id).first<number>('n')) >= MAX_FILES) fail(400, `A bill can have up to ${MAX_FILES} files.`);
  let name = '';
  try { name = decodeURIComponent(c.req.header('x-file-name') || ''); } catch { /* default below */ }
  name = name.replace(/[\u0000-\u001f\\/:*?"<>|]+/g, ' ').trim().slice(0, 150) || `invoice.${kind!.ext}`;
  const id = newId();
  await db.prepare('INSERT INTO property_payable_files (id, payable_id, file_name, content_type, size, data, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, row.id, name, kind!.type, bytes.length, bytes, c.get('member').id, nowIso()).run();
  await note(c, 'Uploaded invoice to Accounts Payable', `No. ${row.no}: ${name}`);
  return c.json({ id }, 201);
});

payables.get('/:id/files/:fid', async c => {
  const row = await load(c, c.req.param('id'));
  const f = await c.env.DB.prepare('SELECT file_name, content_type, data FROM property_payable_files WHERE id = ? AND payable_id = ?').bind(c.req.param('fid'), row.id)
    .first<{ file_name: string; content_type: string; data: Uint8Array }>();
  if (!f) fail(404, 'File not found.');
  const inline = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(f!.content_type);
  return new Response(f!.data, {
    headers: {
      'content-type': f!.content_type,
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="invoice"; filename*=UTF-8''${encodeURIComponent(f!.file_name)}`,
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; object-src 'self'",
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    },
  });
});

payables.post('/:id/files/:fid/remove', async c => {
  const row = await load(c, c.req.param('id'));
  const r = await c.env.DB.prepare('DELETE FROM property_payable_files WHERE id = ? AND payable_id = ?').bind(c.req.param('fid'), row.id).run();
  if (!r.meta.changes) fail(404, 'File not found.');
  await note(c, 'Removed invoice from Accounts Payable', `No. ${row.no}`);
  return c.json({ ok: true });
});
