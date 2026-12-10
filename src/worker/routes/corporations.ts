import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { CA_JURISDICTIONS, CORP_STATUSES, jurisdictionName, TAX_DONE, TAX_STATUSES, US_JURISDICTIONS } from '../../shared/constants';
import type { AppEnv } from '../env';
import { checkStaff, isAdmin, requireAdmin, requireDivision, requireOwner } from '../policy';
import { open, seal } from '../secretbox';
import { audit, body, businessDate, csvCell, fail, newId, nowIso, optDate, rev, rowsToApi, text, toApi } from '../util';

/**
 * Accounting › Corporations: the corporations chart (Active, Inactive once its asset is sold, Closed once it is shut down)
 * and the income tax filing tracker (CRA for Canadian corporations, IRS for American ones). Accounting division only.
 * PINs are stored encrypted and shown only when someone asks to see one (which is logged).
 */
export const corporations = new Hono<AppEnv>();
corporations.use('*', async (c, next) => { requireDivision(c, 'accounting'); await next(); });

type Row = Record<string, any>;
const STATUS_IDS = CORP_STATUSES.map(s => s[0]) as ['active', 'inactive', 'closed'];
const statusName = (s: string) => CORP_STATUSES.find(x => x[0] === s)?.[1] ?? s;
const pad = (n: number) => String(n).padStart(2, '0');

/* ---------------- Deadlines ---------------- */
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12
/** Add whole months; a year end on the last day of a month stays on the last day. */
function addMonths(date: string, months: number) {
  const [y, m, d] = date.split('-').map(Number);
  const t = m - 1 + months, ny = y + Math.floor(t / 12), nm = (t % 12) + 1;
  const day = d === lastDay(y, m) ? lastDay(ny, nm) : Math.min(d, lastDay(ny, nm));
  return `${ny}-${pad(nm)}-${pad(day)}`;
}
/** A deadline on a Saturday or Sunday moves to the Monday after. */
function nextBusinessDay(date: string) {
  const t = new Date(date + 'T12:00:00Z'), dow = t.getUTCDay();
  if (dow === 6) t.setUTCDate(t.getUTCDate() + 2);
  else if (dow === 0) t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}
/**
 * Usual deadlines (always check them; they can be edited on each filing):
 * CRA T2: file within 6 months of the year end; balance owing within 2 months (3 for many CCPCs).
 * IRS 1120: the 15th day of the 4th month after the year end (3rd month for a June 30 year end in tax years starting before 2026); tax is due the same day.
 */
export function defaultDeadlines(authority: 'CRA' | 'IRS', yearEnd: string) {
  if (authority === 'CRA') return { dueDate: nextBusinessDay(addMonths(yearEnd, 6)), paymentDue: nextBusinessDay(addMonths(yearEnd, 2)) };
  const [y, m] = yearEnd.split('-').map(Number);
  // A year ending June 30, Y began July 1, Y-1: the 3rd-month rule applies while that start is before 2026.
  const months = m === 6 && y <= 2026 ? 3 : 4;
  const t = m - 1 + months, ny = y + Math.floor(t / 12), nm = (t % 12) + 1;
  const due = nextBusinessDay(`${ny}-${pad(nm)}-15`);
  return { dueDate: due, paymentDue: due };
}
/** The most recent fiscal year end on or before today, from an MM-DD year end. */
export function latestYearEnd(fye: string, today: string) {
  const [mm, dd] = fye.split('-').map(Number);
  const make = (y: number) => `${y}-${pad(mm)}-${pad(Math.min(dd, lastDay(y, mm)))}`;
  const y = Number(today.slice(0, 4));
  return make(y) <= today ? make(y) : make(y - 1);
}

/* ---------------- Corporations ---------------- */
const fye = z.union([z.string().regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'must be a month and day, e.g. 12-31'), z.literal('')]).default('');
const corpInput = z.object({
  name: z.string().trim().min(1, 'is required').max(200), country: z.enum(['CA', 'US']).default('CA'),
  businessNumber: z.string().trim().max(40).default(''), description: text(2000), assets: text(2000), fiscalYearEnd: fye, comments: text(4000),
  /** undefined keeps the stored PIN; '' clears it. */
  pin: z.string().trim().max(60).optional(),
  jurisdiction: z.string().trim().max(10).default(''), licenceName: text(200), licenceExpiry: optDate,
}).refine(v => !v.jurisdiction || (v.country === 'US' ? US_JURISDICTIONS : CA_JURISDICTIONS).some(j => j[0] === v.jurisdiction), { message: 'Choose where it’s incorporated from the list for its country.', path: ['jurisdiction'] });

async function history(c: Context<AppEnv>, corpId: string, action: string, detail = '') {
  await c.env.DB.prepare('INSERT INTO corporation_history (id, corporation_id, at, actor_id, action, detail) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(newId(), corpId, nowIso(), c.get('member').id, action, detail.slice(0, 1000)).run();
}
async function loadCorp(c: Context<AppEnv>, id: string) {
  const r = await c.env.DB.prepare('SELECT * FROM corporations WHERE id = ?').bind(id).first<Row>();
  if (!r) fail(404, 'Corporation not found.');
  return r!;
}
const corpOut = (r: Row) => { const { pin_sealed, ...rest } = r; return { ...toApi<Row>(rest), hasPin: !!pin_sealed }; };

corporations.get('/corporations', async c => {
  const status = c.req.query('status') || 'active';
  if (status !== 'all' && !STATUS_IDS.includes(status as never)) fail(400, 'Choose Active, Inactive or Closed.');
  const db = c.env.DB;
  const { results } = await db.prepare(`SELECT c.*,
      (SELECT COUNT(*) FROM tax_filings f WHERE f.corporation_id = c.id AND f.status NOT IN (${TAX_DONE.map(() => '?').join(',')})) AS open_filings,
      (SELECT MIN(CASE WHEN f.extended_to <> '' THEN f.extended_to ELSE f.due_date END) FROM tax_filings f WHERE f.corporation_id = c.id AND f.status NOT IN (${TAX_DONE.map(() => '?').join(',')}) AND f.due_date <> '') AS next_due
    FROM corporations c ${status === 'all' ? '' : 'WHERE c.status = ?'} ORDER BY c.name COLLATE NOCASE`).bind(...TAX_DONE, ...TAX_DONE, ...(status === 'all' ? [] : [status])).all<Row>();
  const { results: counts } = await db.prepare('SELECT status, COUNT(*) AS n FROM corporations GROUP BY status').all<Row>();
  return c.json({ corporations: results.map(corpOut), counts: Object.fromEntries(STATUS_IDS.map(s => [s, Number(counts.find(r => r.status === s)?.n ?? 0)])) });
});

corporations.post('/corporations', async c => {
  const m = c.get('member'), v = await body(c, corpInput);
  const id = newId(), t = nowIso();
  await c.env.DB.prepare(`INSERT INTO corporations (id, name, country, business_number, pin_sealed, description, assets, fiscal_year_end, comments, jurisdiction, licence_name, licence_expiry, created_by, created_at, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, v.name, v.country, v.businessNumber, v.pin ? await seal(c.env, v.pin, `corp-pin:${id}`) : null, v.description, v.assets, v.fiscalYearEnd, v.comments, v.jurisdiction, v.licenceName, v.licenceExpiry, m.id, t, m.id, t).run();
  await history(c, id, 'Added', `Added as Active (${v.country === 'CA' ? 'files with the CRA' : 'files with the IRS'})`);
  await audit(c, 'Added corporation', v.name);
  return c.json({ id }, 201);
});

corporations.patch('/corporations/:id', async c => {
  const m = c.get('member'), v = await body(c, corpInput.and(z.object({ rev })));
  const r = await loadCorp(c, c.req.param('id'));
  const pin = v.pin === undefined ? r.pin_sealed : v.pin ? await seal(c.env, v.pin, `corp-pin:${r.id}`) : null;
  const res = await c.env.DB.prepare(`UPDATE corporations SET name = ?, country = ?, business_number = ?, pin_sealed = ?, description = ?, assets = ?, fiscal_year_end = ?, comments = ?,
      jurisdiction = ?, licence_name = ?, licence_expiry = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
    .bind(v.name, v.country, v.businessNumber, pin, v.description, v.assets, v.fiscalYearEnd, v.comments, v.jurisdiction, v.licenceName, v.licenceExpiry, m.id, nowIso(), r.id, v.rev).run();
  if (!res.meta.changes) fail(409, 'This corporation was changed by someone else since you opened it. Refresh and try again.');
  const changed = ([['name', 'name', 'Name'], ['country', 'country', 'Country'], ['businessNumber', 'business_number', 'Business number'], ['assets', 'assets', 'Assets held'],
    ['fiscalYearEnd', 'fiscal_year_end', 'Fiscal year end'], ['description', 'description', 'Description'], ['comments', 'comments', 'Comments'],
    ['jurisdiction', 'jurisdiction', 'Incorporated in'], ['licenceName', 'licence_name', 'Licensed business name'], ['licenceExpiry', 'licence_expiry', 'Licence expiry']] as const)
    .filter(([k, col]) => String(v[k] ?? '') !== String(r[col] ?? '')).map(([, , l]) => l as string);
  if (v.pin !== undefined && pin !== r.pin_sealed) changed.push(v.pin ? 'PIN changed' : 'PIN removed');
  if (changed.length) await history(c, r.id, 'Updated', changed.join(', '));
  await audit(c, 'Updated corporation', v.name);
  return c.json({ ok: true });
});

/** Move between Active, Inactive (asset sold) and Closed (corporation shut down). */
corporations.post('/corporations/:id/status', async c => {
  const m = c.get('member');
  const v = await body(c, z.object({ rev, status: z.enum(STATUS_IDS), date: optDate, note: text(1000) }));
  const r = await loadCorp(c, c.req.param('id'));
  if (r.status === v.status) return c.json({ ok: true });
  const date = v.date || businessDate();
  const res = await c.env.DB.prepare('UPDATE corporations SET status = ?, status_date = ?, status_note = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?')
    .bind(v.status, v.status === 'active' ? '' : date, v.status === 'active' ? '' : v.note, m.id, nowIso(), r.id, v.rev).run();
  if (!res.meta.changes) fail(409, 'This corporation was changed by someone else since you opened it. Refresh and try again.');
  await history(c, r.id, `Moved to ${statusName(v.status)}`, `${statusName(r.status)} → ${statusName(v.status)} on ${date}${v.note ? `: ${v.note}` : ''}`);
  await audit(c, `Moved corporation to ${statusName(v.status)}`, r.name);
  return c.json({ ok: true });
});

/** Show the PIN. Every look is recorded on the corporation and in the audit log. */
corporations.post('/corporations/:id/pin', async c => {
  const r = await loadCorp(c, c.req.param('id'));
  if (!r.pin_sealed) fail(404, 'No PIN is stored for this corporation.');
  const pin = await open(c.env, r.pin_sealed, `corp-pin:${r.id}`);
  await history(c, r.id, 'PIN viewed');
  await audit(c, 'Viewed corporation PIN', r.name);
  return c.json({ pin });
});

corporations.get('/corporations/:id/history', async c => {
  const { results } = await c.env.DB.prepare('SELECT h.at, h.action, h.detail, u.name AS actor_name FROM corporation_history h LEFT JOIN members u ON u.id = h.actor_id WHERE h.corporation_id = ? ORDER BY h.at DESC')
    .bind(c.req.param('id')).all();
  return c.json({ history: rowsToApi(results) });
});

corporations.post('/corporations/:id/delete', async c => {
  requireOwner(c);
  const r = await loadCorp(c, c.req.param('id'));
  const n = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM tax_filings WHERE corporation_id = ?').bind(r.id).first<number>('n');
  if (n) fail(400, 'This corporation has tax filings on record. Move it to Closed instead, so its history is kept.');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM corporation_history WHERE corporation_id = ?').bind(r.id),
    c.env.DB.prepare('DELETE FROM corporations WHERE id = ?').bind(r.id),
  ]);
  await audit(c, 'Removed corporation', r.name);
  return c.json({ ok: true });
});

/** The chart as a spreadsheet (administrators; PINs are never exported). */
corporations.get('/corporations-export', async c => {
  requireAdmin(c);
  const { results } = await c.env.DB.prepare("SELECT * FROM corporations ORDER BY CASE status WHEN 'active' THEN 1 WHEN 'inactive' THEN 2 ELSE 3 END, name COLLATE NOCASE").all<Row>();
  const lines = [['No.', 'Corporation', 'Status', 'Country', 'Incorporated in', 'Licensed business name', 'Licence expires', 'CRA BN / EIN', 'PIN on file', 'Description', 'Assets held', 'Fiscal year end', 'Comments', 'Status date', 'Status note'],
    ...results.map((r, i) => [i + 1, r.name, statusName(r.status), r.country === 'CA' ? 'Canada' : 'United States', r.jurisdiction ? jurisdictionName(String(r.country), String(r.jurisdiction)) : '', r.licence_name, r.licence_expiry, r.business_number, r.pin_sealed ? 'Yes' : 'No', r.description, r.assets, r.fiscal_year_end, r.comments, r.status_date, r.status_note])];
  await audit(c, 'Exported the corporations chart', `${results.length} corporations`);
  return new Response('﻿' + lines.map(l => l.map(csvCell).join(',')).join('\r\n'), {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="corporations-${businessDate()}.csv"` },
  });
});

/* ---------------- Income tax filings ---------------- */
const filingInput = z.object({
  form: z.string().trim().min(1, 'is required').max(40), status: z.enum(TAX_STATUSES).default('Not started'), ownerId: z.string().nullable().default(null), preparer: text(200),
  dueDate: optDate, paymentDue: optDate, extendedTo: optDate, filedOn: optDate, confirmation: text(100), amountCents: z.number().int().min(-100_000_000_00).max(100_000_000_00).nullable().default(null),
  paidOn: optDate, assessedOn: optDate, notes: text(4000),
});
const FILING_SELECT = `SELECT f.*, c.name AS corporation_name, c.status AS corporation_status, c.country, c.business_number, c.fiscal_year_end, o.name AS owner_name
  FROM tax_filings f JOIN corporations c ON c.id = f.corporation_id LEFT JOIN members o ON o.id = f.owner_id`;

corporations.get('/tax-filings', async c => {
  const authority = c.req.query('authority') || '';
  if (authority && !['CRA', 'IRS'].includes(authority)) fail(400, 'Choose CRA or IRS.');
  const { results } = await c.env.DB.prepare(`${FILING_SELECT} ${authority ? 'WHERE f.authority = ?' : ''} ORDER BY f.year_end DESC, c.name COLLATE NOCASE`).bind(...(authority ? [authority] : [])).all<Row>();
  return c.json({ filings: rowsToApi(results), today: businessDate() });
});

corporations.post('/tax-filings', async c => {
  const m = c.get('member');
  const v = await body(c, filingInput.extend({ corporationId: z.string().min(1), yearEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date (YYYY-MM-DD)') }));
  const corp = await loadCorp(c, v.corporationId);
  await checkStaff(c.env.DB, v.ownerId, 'accounting', 'person responsible');
  const authority = corp.country === 'US' ? 'IRS' : 'CRA';
  const d = defaultDeadlines(authority, v.yearEnd);
  const id = newId(), t = nowIso();
  await c.env.DB.prepare(`INSERT INTO tax_filings (id, corporation_id, authority, year_end, form, status, owner_id, preparer, due_date, payment_due, extended_to, filed_on, confirmation, currency,
      amount_cents, paid_on, assessed_on, notes, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, corp.id, authority, v.yearEnd, v.form, v.status, v.ownerId, v.preparer, v.dueDate || d.dueDate, v.paymentDue || d.paymentDue, v.extendedTo, v.filedOn, v.confirmation,
      authority === 'IRS' ? 'USD' : 'CAD', v.amountCents, v.paidOn, v.assessedOn, v.notes, m.id, t, m.id, t).run()
    .catch(e => { if (/UNIQUE/.test(String(e))) fail(409, `There’s already a ${v.form} for ${corp.name} for the year ending ${v.yearEnd}.`); throw e; });
  await history(c, corp.id, 'Tax filing added', `${authority} ${v.form}, year ending ${v.yearEnd}`);
  return c.json({ id }, 201);
});

corporations.patch('/tax-filings/:id', async c => {
  const m = c.get('member'), v = await body(c, filingInput.extend({ rev }));
  const f = await c.env.DB.prepare('SELECT f.*, c.name FROM tax_filings f JOIN corporations c ON c.id = f.corporation_id WHERE f.id = ?').bind(c.req.param('id')).first<Row>();
  if (!f) fail(404, 'Tax filing not found.');
  await checkStaff(c.env.DB, v.ownerId, 'accounting', 'person responsible');
  if (v.status === 'Filed' && !v.filedOn) v.filedOn = businessDate();
  const r = await c.env.DB.prepare(`UPDATE tax_filings SET form = ?, status = ?, owner_id = ?, preparer = ?, due_date = ?, payment_due = ?, extended_to = ?, filed_on = ?, confirmation = ?,
      amount_cents = ?, paid_on = ?, assessed_on = ?, notes = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
    .bind(v.form, v.status, v.ownerId, v.preparer, v.dueDate, v.paymentDue, v.extendedTo, v.filedOn, v.confirmation, v.amountCents, v.paidOn, v.assessedOn, v.notes, m.id, nowIso(), f!.id, v.rev).run();
  if (!r.meta.changes) fail(409, 'This filing was changed by someone else since you opened it. Refresh and try again.');
  if (v.status !== f!.status) await history(c, f!.corporation_id, 'Tax filing', `${f!.authority} ${v.form} (year ending ${f!.year_end}): ${f!.status} → ${v.status}`);
  return c.json({ ok: true });
});

corporations.post('/tax-filings/:id/delete', async c => {
  requireOwner(c);
  const f = (await c.env.DB.prepare('SELECT f.*, c.name FROM tax_filings f JOIN corporations c ON c.id = f.corporation_id WHERE f.id = ?').bind(c.req.param('id')).first<Row>()) ?? fail(404, 'Tax filing not found.');
  await c.env.DB.prepare('DELETE FROM tax_filings WHERE id = ?').bind(f.id).run();
  await history(c, f.corporation_id, 'Tax filing removed', `${f.authority} ${f.form}, year ending ${f.year_end}`);
  await audit(c, 'Removed tax filing', `${f.name}: ${f.authority} ${f.form} ${f.year_end}`);
  return c.json({ ok: true });
});

/**
 * Add the return for the most recent fiscal year end of every Active and Inactive corporation that doesn't have one yet
 * (T2 with the CRA for Canadian corporations, 1120 with the IRS for American ones). Closed corporations are left out;
 * add a final return for one by hand.
 */
corporations.post('/tax-filings/generate', async c => {
  const m = c.get('member'), db = c.env.DB, today = businessDate();
  const { results } = await db.prepare("SELECT * FROM corporations WHERE status <> 'closed'").all<Row>();
  let added = 0;
  const skipped: string[] = [];
  for (const corp of results) {
    if (!corp.fiscal_year_end) { skipped.push(corp.name); continue; }
    const yearEnd = latestYearEnd(corp.fiscal_year_end, today), authority = corp.country === 'US' ? 'IRS' : 'CRA', form = authority === 'IRS' ? '1120' : 'T2';
    const exists = await db.prepare('SELECT 1 FROM tax_filings WHERE corporation_id = ? AND year_end = ?').bind(corp.id, yearEnd).first();
    if (exists) continue;
    const d = defaultDeadlines(authority, yearEnd), t = nowIso();
    await db.prepare(`INSERT INTO tax_filings (id, corporation_id, authority, year_end, form, due_date, payment_due, currency, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(newId(), corp.id, authority, yearEnd, form, d.dueDate, d.paymentDue, authority === 'IRS' ? 'USD' : 'CAD', m.id, t, m.id, t).run();
    await history(c, corp.id, 'Tax filing added', `${authority} ${form}, year ending ${yearEnd}`);
    added++;
  }
  return c.json({ added, skipped });
});

/** Filings due within two weeks (or overdue): for the person responsible, or for accounting administrators when no one is. */
export async function taxFilingsDue(db: D1Database, m: { id: string; role: string }, by: string) {
  const { results } = await db.prepare(`SELECT f.id, f.authority, f.form, f.year_end, f.owner_id, f.status, CASE WHEN f.extended_to <> '' THEN f.extended_to ELSE f.due_date END AS due, c.name
    FROM tax_filings f JOIN corporations c ON c.id = f.corporation_id
    WHERE f.status NOT IN (${TAX_DONE.map(() => '?').join(',')}) AND f.due_date <> '' AND CASE WHEN f.extended_to <> '' THEN f.extended_to ELSE f.due_date END <= ?
      AND (f.owner_id = ? OR (f.owner_id IS NULL AND ?))`).bind(...TAX_DONE, by, m.id, isAdmin(m as never) ? 1 : 0).all<Row>();
  return results;
}
