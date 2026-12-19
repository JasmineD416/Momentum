import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { checkStaff, requireAdmin, requireFirm, requireOwner } from '../policy';
import { assertUpdated, audit, body, csvCell, fail, httpsUrl, newId, nowIso, optDate, rev, text, toApi, toCents } from '../util';
import { excelDate, readXlsx } from '../xlsx';
import { nyDate } from '../../shared/time';
import { SETTLEMENT_HAS_DATA } from './records';
import { FILE_OUTCOMES } from '../../shared/constants';

/**
 * JD Law master file chart: every file the firm is carrying, grouped as the firm's spreadsheet was
 * (Active, Settled / closed, Transferred, Verify / intake), with litigation steps, next action, deadline and fees.
 */
export const fileChart = new Hono<AppEnv>();
fileChart.use('*', async (c, next) => { requireFirm(c); await next(); });

export const SECTIONS = { active: 'Active', closed: 'Settled – Closed', transferred: 'Transferred', intake: 'Verify – Intake' } as const;
type Section = keyof typeof SECTIONS;
const SECTION_IDS = Object.keys(SECTIONS) as [Section, ...Section[]];

const cents = z.number().int().nonnegative().max(100_000_000_00).nullable().default(null);
const rowInput = z.object({
  section: z.enum(SECTION_IDS), clientMatter: z.string().trim().min(1, 'is required').max(200),
  referral: text(120), fileType: text(120), jurisdiction: text(120), fileNumber: text(40), lossDate: text(80),
  das: text(80), claimIssued: text(300), defence: text(300), discovery: text(300), mediation: text(300), pretrial: text(300),
  status: text(200), nextAction: text(4000), ownerId: z.string().nullable().default(null), nextDeadline: optDate,
  payer: text(200), currency: z.enum(['CAD', 'USD']).default('CAD'), feesCents: cents, taxCents: cents, paymentsCents: cents,
  feeTerms: text(500), verification: z.enum(['Review', 'Verified']).default('Review'), boxLink: httpsUrl, emailLink: httpsUrl,
  outcome: z.union([z.enum(FILE_OUTCOMES), z.literal('')]).default(''), outcomeDate: optDate,
});
type RowInput = z.infer<typeof rowInput>;

const COLS: [keyof RowInput, string][] = [
  ['section', 'section'], ['clientMatter', 'client_matter'], ['referral', 'referral'], ['fileType', 'file_type'], ['jurisdiction', 'jurisdiction'],
  ['fileNumber', 'file_number'], ['lossDate', 'loss_date'], ['das', 'das'], ['claimIssued', 'claim_issued'], ['defence', 'defence'],
  ['discovery', 'discovery'], ['mediation', 'mediation'], ['pretrial', 'pretrial'], ['status', 'status'], ['nextAction', 'next_action'],
  ['ownerId', 'owner_id'], ['nextDeadline', 'next_deadline'], ['payer', 'payer'], ['currency', 'currency'], ['feesCents', 'fees_cents'],
  ['taxCents', 'tax_cents'], ['paymentsCents', 'payments_cents'], ['feeTerms', 'fee_terms'], ['verification', 'verification'],
  ['boxLink', 'box_link'], ['emailLink', 'email_link'], ['outcome', 'outcome'], ['outcomeDate', 'outcome_date'],
];

/**
 * How the file ended, for the PNC dashboard. A Settled – Closed file must say whether it settled or closed without a monetary
 * settlement; a transferred file is "Transferred out". The date defaults to today (Toronto), or stays as recorded. Files moved
 * back to Active or Verify – Intake lose the outcome.
 */
function withOutcome(v: RowInput, cur?: { section: string; outcome: string; outcome_date: string }): RowInput {
  const kept = (s: string) => (cur && cur.section === s && cur.outcome_date) || nyDate();
  if (v.section === 'transferred') return { ...v, outcome: 'Transferred out', outcomeDate: v.outcomeDate || kept('transferred') };
  if (v.section === 'closed') {
    if (v.outcome !== 'Settled' && v.outcome !== 'Closed without monetary settlement') fail(400, 'Choose how the file closed: Settled, or Closed without monetary settlement.');
    return { ...v, outcomeDate: v.outcomeDate || kept('closed') };
  }
  return { ...v, outcome: '', outcomeDate: '' };
}

/** Fees + tax − payments, or null when nothing has been recorded. */
const outstanding = (r: Record<string, unknown>) =>
  r.fees_cents == null && r.tax_cents == null && r.payments_cents == null ? null : Number(r.fees_cents ?? 0) + Number(r.tax_cents ?? 0) - Number(r.payments_cents ?? 0);
const rowOut = (r: Record<string, unknown>) => ({ ...toApi<Record<string, unknown>>(r), outstandingCents: outstanding(r) });

const SELECT = `SELECT f.*, o.name AS owner_name,
  (SELECT m.client_id FROM matters m WHERE f.file_number <> '' AND m.file_number = f.file_number) AS client_id
  FROM file_chart f LEFT JOIN members o ON o.id = f.owner_id`;

fileChart.get('/', async c => {
  const section = c.req.query('section') || 'active';
  if (section !== 'all' && !(section in SECTIONS)) fail(400, 'Choose a section.');
  const db = c.env.DB;
  const { results } = await db.prepare(`${SELECT} ${section === 'all' ? '' : 'WHERE f.section = ?'} ORDER BY f.client_matter COLLATE NOCASE`)
    .bind(...(section === 'all' ? [] : [section])).all<Record<string, unknown>>();
  const { results: all } = await db.prepare('SELECT section, currency, fees_cents, tax_cents, payments_cents FROM file_chart').all<Record<string, unknown>>();
  const counts = Object.fromEntries(SECTION_IDS.map(s => [s, 0])) as Record<Section, number>;
  const owing = { CAD: 0, USD: 0 } as Record<string, number>;
  for (const r of all) { counts[r.section as Section]++; owing[String(r.currency)] += Math.max(0, outstanding(r) ?? 0); }
  return c.json({ rows: results.map(rowOut), counts, owing });
});

async function checkOwner(c: Parameters<typeof requireFirm>[0], v: RowInput, before: unknown = null) {
  if (!v.ownerId || v.ownerId === before) return;
  const o = await checkStaff(c.env.DB, v.ownerId, 'jdco', 'the file owner');
  // Only lawyers own files (People › Edit › Lawyer); Jasmine (the Owner) always can.
  if (!(await c.env.DB.prepare("SELECT 1 FROM members WHERE id = ? AND (lawyer = 1 OR role = 'Owner')").bind(o!.id).first())) fail(400, 'Choose a lawyer as the file owner.');
}

fileChart.post('/', async c => {
  const v = withOutcome(await body(c, rowInput));
  await checkOwner(c, v);
  const id = newId(), t = nowIso(), me = c.get('member').id;
  await c.env.DB.prepare(`INSERT INTO file_chart (id, ${COLS.map(([, col]) => col).join(', ')}, created_by, created_at, updated_by, updated_at)
    VALUES (?, ${COLS.map(() => '?').join(', ')}, ?, ?, ?, ?)`).bind(id, ...COLS.map(([k]) => v[k]), me, t, me, t).run();
  await audit(c, 'Added file to file chart', fileLabel(v), 'firm');
  return c.json({ id }, 201);
});

fileChart.patch('/:id', async c => {
  const raw = await body(c, rowInput.extend({ rev }));
  const db = c.env.DB, id = c.req.param('id');
  const cur = await db.prepare('SELECT owner_id, section, outcome, outcome_date FROM file_chart WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!cur) fail(404, 'File not found.');
  const v = { ...withOutcome(raw, cur as { section: string; outcome: string; outcome_date: string }), rev: raw.rev };
  await checkOwner(c, v, cur!.owner_id);
  const r = await db.prepare(`UPDATE file_chart SET ${COLS.map(([, col]) => `${col} = ?`).join(', ')}, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
    .bind(...COLS.map(([k]) => v[k]), c.get('member').id, nowIso(), id, v.rev).run();
  assertUpdated(r, 'This file');
  await audit(c, 'Updated file chart', fileLabel(v), 'firm');
  return c.json({ ok: true });
});

fileChart.post('/:id/delete', async c => {
  requireOwner(c);
  const db = c.env.DB, id = c.req.param('id');
  const cur = await db.prepare('SELECT client_matter, file_number FROM file_chart WHERE id = ?').bind(id).first<Record<string, string>>();
  if (!cur) fail(404, 'File not found.');
  if (await db.prepare(`SELECT 1 FROM jd_settlements s WHERE s.file_chart_id = ? AND ${SETTLEMENT_HAS_DATA}`).bind(id).first()) fail(409, 'This file has a record in Accounting › JD Law settlements with amounts or payments entered. Remove that record first.');
  await db.batch([db.prepare('DELETE FROM jd_settlements WHERE file_chart_id = ?').bind(id), db.prepare('DELETE FROM file_chart WHERE id = ?').bind(id)]);
  await audit(c, 'Removed file from file chart', fileLabel({ clientMatter: cur!.client_matter, fileNumber: cur!.file_number }), 'firm');
  return c.json({ ok: true });
});

const fileLabel = (v: { clientMatter: string; fileNumber: string }) => (v.fileNumber ? `${v.fileNumber} ${v.clientMatter}` : v.clientMatter);

/* -------- Export (administrators) -------- */
const HEADERS = ['Section', 'Client / matter', 'Referral', 'File type', 'Jurisdiction', 'File no.', 'Date of loss', 'Notice', 'Claim issued / served', 'Defence received', 'Discovery', 'Mediation', 'TR / pretrial', 'Status', 'Next action / comments', 'Owner', 'Next deadline', 'Receiving firm / payer', 'Currency', 'Legal fees billed', 'HST / GST billed', 'Payments against fees + tax', 'Outstanding fees + tax', 'Fee entitlement / terms', 'Verification', 'Source / Box', 'Email / secondary source'];
const amt = (n: unknown) => (n == null ? '' : (Number(n) / 100).toFixed(2));

fileChart.get('/export', async c => {
  requireAdmin(c);
  const { results } = await c.env.DB.prepare(`${SELECT} ORDER BY CASE f.section WHEN 'active' THEN 1 WHEN 'closed' THEN 2 WHEN 'transferred' THEN 3 ELSE 4 END, f.client_matter COLLATE NOCASE`).all<Record<string, unknown>>();
  const lines = [HEADERS.map(csvCell).join(',')];
  for (const r of results) lines.push([SECTIONS[r.section as Section], r.client_matter, r.referral, r.file_type, r.jurisdiction, r.file_number, r.loss_date, r.das, r.claim_issued, r.defence, r.discovery, r.mediation, r.pretrial, r.status, r.next_action, r.owner_name ?? '', r.next_deadline, r.payer, r.currency, amt(r.fees_cents), amt(r.tax_cents), amt(r.payments_cents), amt(outstanding(r)), r.fee_terms, r.verification, r.box_link, r.email_link].map(csvCell).join(','));
  await audit(c, 'Exported file chart', `${results.length} files`, 'firm');
  return new Response('﻿' + lines.join('\r\n') + '\r\n', { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="file-chart.csv"', 'cache-control': 'no-store' } });
});

/* -------- Import the firm's Excel chart (administrators) -------- */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const SHEETS: [RegExp, Section][] = [[/^active/, 'active'], [/settled|closed/, 'closed'], [/transferred/, 'transferred'], [/verify|intake/, 'intake']];
const HEADER_KEYS: [RegExp, string][] = [
  [/^client( matter)?$/, 'clientMatter'], [/^referral/, 'referral'], [/^file type/, 'fileType'], [/^jurisdiction/, 'jurisdiction'],
  [/^file no|^file number/, 'fileNumber'], [/^date of loss/, 'lossDate'], [/^das$|^notice$/, 'das'], [/^claim issued/, 'claimIssued'],
  [/^defence/, 'defence'], [/^discovery/, 'discovery'], [/^mediation/, 'mediation'], [/^tr pretrial|pretrial/, 'pretrial'],
  [/^status/, 'status'], [/^next action/, 'nextAction'], [/^owner/, 'owner'], [/^next deadline/, 'nextDeadline'],
  [/^receiving firm|payer/, 'payer'], [/^currency/, 'currency'], [/^legal fees billed/, 'fees'], [/^hst|gst/, 'tax'],
  [/^payments/, 'payments'], [/^fee entitlement|terms/, 'feeTerms'], [/^verification/, 'verification'],
  [/^source|box/, 'boxLink'], [/^email|secondary source/, 'emailLink'],
];

type Parsed = { section: Section; sheet: string; line: number; v: RowInput; notes: string[] };

async function parseWorkbook(bytes: Uint8Array, members: { id: string; name: string }[]) {
  let book: Map<string, string[][]>;
  try { book = readXlsx(bytes); } catch { fail(400, 'That file couldn’t be read as an Excel workbook (.xlsx).'); }
  const rows: Parsed[] = [], ignoredSheets: string[] = [];
  const findOwner = (name: string) => {
    const n = norm(name);
    const hits = members.filter(m => norm(m.name) === n || norm(m.name).split(' ')[0] === n);
    return hits.length === 1 ? hits[0].id : null;
  };
  for (const [sheet, grid] of book!) {
    const section = SHEETS.find(([re]) => re.test(norm(sheet)))?.[1];
    const headerAt = grid.findIndex(r => r.some(x => norm(x) === 'client matter'));
    if (!section || headerAt < 0) { ignoredSheets.push(sheet); continue; }
    const keys = grid[headerAt].map(h => HEADER_KEYS.find(([re]) => re.test(norm(h)))?.[1] ?? '');
    for (let i = headerAt + 1; i < grid.length; i++) {
      const raw: Record<string, string> = {};
      keys.forEach((k, j) => { if (k && grid[i][j]) raw[k] = grid[i][j]; });
      if (!raw.clientMatter) continue;
      const notes: string[] = [], extra: string[] = [];
      const money = (k: string, label: string) => {
        if (!raw[k]) return null;
        const n = toCents(raw[k]);
        if (Number.isNaN(n) || n < 0) { extra.push(`${label}: ${raw[k]}`); notes.push(`${label} wasn’t a number; kept in Fee terms`); return null; }
        return n;
      };
      const link = (k: string, label: string) => {
        if (!raw[k]) return '';
        if (/^https:\/\/\S+$/i.test(raw[k])) return raw[k];
        extra.push(`${label}: ${raw[k]}`); notes.push(`${label} wasn’t an https link; kept in Fee terms`); return '';
      };
      let deadline = excelDate(raw.nextDeadline ?? '');
      if (deadline && !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) {
        const d = new Date(deadline + ' 12:00');
        if (!Number.isNaN(d.getTime())) deadline = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        else { extra.push(`Next deadline: ${deadline}`); notes.push('Next deadline wasn’t a date; kept in Fee terms'); deadline = ''; }
      }
      const ownerId = raw.owner ? findOwner(raw.owner) : null;
      if (raw.owner && !ownerId) { extra.push(`Owner: ${raw.owner}`); notes.push(`Owner “${raw.owner}” isn’t a lawyer in Momentum; kept in Fee terms`); }
      const fees = money('fees', 'Legal fees billed'), tax = money('tax', 'HST / GST billed'), payments = money('payments', 'Payments');
      const boxLink = link('boxLink', 'Source / Box'), emailLink = link('emailLink', 'Email / secondary source');
      const cur = (raw.currency || 'CAD').toUpperCase();
      const parsed = rowInput.safeParse({
        section, clientMatter: raw.clientMatter, referral: raw.referral, fileType: raw.fileType, jurisdiction: raw.jurisdiction,
        fileNumber: raw.fileNumber, lossDate: excelDate(raw.lossDate ?? ''), das: raw.das, claimIssued: raw.claimIssued, defence: raw.defence,
        discovery: raw.discovery, mediation: raw.mediation, pretrial: raw.pretrial, status: raw.status, nextAction: raw.nextAction,
        ownerId, nextDeadline: deadline, payer: raw.payer, currency: cur === 'USD' ? 'USD' : 'CAD', feesCents: fees, taxCents: tax, paymentsCents: payments,
        feeTerms: [raw.feeTerms, ...extra].filter(Boolean).join('; '), verification: /^verified$/i.test(raw.verification ?? '') ? 'Verified' : 'Review', boxLink, emailLink,
        // Imported transferred files are "Transferred out" with no date: the spreadsheet doesn't say when, so they aren't counted.
        outcome: section === 'transferred' ? 'Transferred out' : '',
      });
      if (!parsed.success) { notes.push(parsed.error.issues.map(x => `${x.path.join('.')} ${x.message}`).join('; ')); rows.push({ section, sheet, line: i + 1, v: null as never, notes }); continue; }
      rows.push({ section, sheet, line: i + 1, v: parsed.data, notes });
    }
  }
  return { rows, ignoredSheets };
}

fileChart.post('/import', async c => {
  requireAdmin(c);
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) fail(400, 'Choose the Excel file to import.');
  const db = c.env.DB, commit = c.req.query('commit') === '1';
  const { results: members } = await db.prepare("SELECT id, name FROM members WHERE active = 1 AND (role = 'Owner' OR (lawyer = 1 AND divisions LIKE '%\"jdco\"%'))").all<{ id: string; name: string }>();
  const { rows, ignoredSheets } = await parseWorkbook(bytes, members);
  if (!rows.length) fail(400, 'No files were found. The workbook needs sheets named like Active, Settled – Closed, Transferred or Verify – Intake, each with a “Client / matter” column.');
  const { results: existing } = await db.prepare('SELECT file_number, client_matter, file_type FROM file_chart').all<Record<string, string>>();
  // One file number can carry more than one workstream (e.g. accident benefits and the tort claim), so the file type is part of the match.
  const keyOf = (fileNumber: string, clientMatter: string, fileType: string) => (fileNumber ? 'n:' + fileNumber.toLowerCase() : 'c:' + norm(clientMatter)) + '|' + norm(fileType);
  const seen = new Set(existing.map(e => keyOf(e.file_number, e.client_matter, e.file_type)));
  const out = rows.map(r => {
    if (!r.v) return { ...r, result: 'Error' as const };
    const key = keyOf(r.v.fileNumber, r.v.clientMatter, r.v.fileType);
    if (seen.has(key)) return { ...r, result: 'Already in the chart' as const };
    seen.add(key);
    return { ...r, result: 'New' as const };
  });
  const fresh = out.filter(r => r.result === 'New');
  if (commit && fresh.length) {
    const t = nowIso(), me = c.get('member').id;
    const sql = `INSERT INTO file_chart (id, ${COLS.map(([, col]) => col).join(', ')}, created_by, created_at, updated_by, updated_at) VALUES (?, ${COLS.map(() => '?').join(', ')}, ?, ?, ?, ?)`;
    await db.batch(fresh.map(r => db.prepare(sql).bind(newId(), ...COLS.map(([k]) => r.v[k]), me, t, me, t)));
    await audit(c, 'Imported file chart', `${fresh.length} files`, 'firm');
  }
  const bySection = Object.fromEntries(SECTION_IDS.map(s => [s, out.filter(r => r.section === s && r.result === 'New').length]));
  return c.json({
    committed: commit, newCount: fresh.length, bySection, ignoredSheets,
    duplicates: out.filter(r => r.result === 'Already in the chart').map(r => ({ sheet: r.sheet, line: r.line, name: r.v.clientMatter })),
    errors: out.filter(r => r.result === 'Error').map(r => ({ sheet: r.sheet, line: r.line, message: r.notes.join('; ') })),
    notes: out.filter(r => r.result === 'New' && r.notes.length).map(r => ({ sheet: r.sheet, line: r.line, name: r.v.clientMatter, message: r.notes.join('; ') })),
  });
});

/** Open files whose next deadline is within a day, for the owner's attention centre. */
export async function fileChartDeadlines(db: D1Database, memberId: string, by: string) {
  const { results } = await db.prepare("SELECT id, client_matter, file_number, next_deadline, next_action FROM file_chart WHERE owner_id = ? AND section IN ('active', 'intake', 'transferred') AND next_deadline <> '' AND next_deadline <= ?")
    .bind(memberId, by).all<Record<string, string>>();
  return results;
}
