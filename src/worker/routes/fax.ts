import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv, Member } from '../env';
import { boxConfigured } from '../fax/box';
import { canSeeFax, DEFAULT_SETTINGS, displayNumber, faxAudit, loadSettings, ORG, refLabel, requireFaxRole, seesAll, sha256Hex, toE164, torontoDate, torontoDateTime, verifyAuditChain, visibleWhere, type FaxRole, type FaxSettings } from '../fax/core';
import { boxNames, buildConfirmation, buildFaxPdf, CATEGORY_ACTION, CATEGORY_LABEL, dayBounds, fileInBox, monthSpend, monthStart, nextRefSync, reportData, runFaxScheduler, submitOne, type FailureCategory } from '../fax/engine';
import { faxLink, memberEmail, notify } from '../fax/notify';
import { faxFileKind, MAX_FAX_FILE_BYTES, normalizeUpload } from '../fax/pdf';
import { scanBytes, scannerConfigured, type ScanResult } from '../fax/scan';
import { nyInstant } from '../../shared/time';
import { providerFor, simulateIncoming } from '../fax/provider';
import { isOwner } from '../policy';
import { body, businessDate, csvCell, dateStr, fail, httpsUrl, newId, nowIso, optEmail, rev, rowsToApi, text, toApi } from '../util';

/**
 * Fax Centre API. Every route checks the person's fax role itself (JD&Co access; management and intake see every
 * fax, other staff see faxes they sent, drafted or were assigned). Documents are never returned to anyone who
 * can't see the fax.
 */
export const fax = new Hono<AppEnv>();
type Row = Record<string, any>;

async function who(c: Context<AppEnv>, need?: FaxRole[]) {
  const m = c.get('member'), db = c.env.DB;
  const s = await loadSettings(db);
  const role = requireFaxRole(m, s, need);
  return { m, s, role, db };
}
async function loadFax(c: Context<AppEnv>, id: string, x: { m: Member; role: FaxRole }) {
  const f = await c.env.DB.prepare('SELECT * FROM fax_records WHERE id = ? AND org = ?').bind(id, ORG).first<Row>();
  if (!f || !canSeeFax(x.m, x.role, f as never)) fail(404, 'Fax not found.');
  return f!;
}
const isMine = (m: Member, f: Row) => f.sender_id === m.id || f.assigned_id === m.id || f.created_by === m.id;
const canEditDraft = (m: Member, role: FaxRole, f: Row) => f.status === 'Draft' && (f.created_by === m.id || role === 'management');
const canAssign = (role: FaxRole) => seesAll(role);
const canFile = (m: Member, role: FaxRole, f: Row) => seesAll(role) || f.assigned_id === m.id || f.sender_id === m.id;
const canRetry = (m: Member, role: FaxRole, f: Row) => seesAll(role) || isMine(m, f);
function permissions(m: Member, role: FaxRole, f: Row) {
  return {
    editDraft: canEditDraft(m, role, f), assign: canAssign(role) && f.direction === 'in', file: canFile(m, role, f), retry: canRetry(m, role, f) && f.direction === 'out',
    process: f.direction === 'in' && (seesAll(role) || f.assigned_id === m.id), legalHold: role === 'management',
    delete: f.status === 'Draft' ? canEditDraft(m, role, f) : isOwner(m) && !f.legal_hold,
  };
}

const LIST_SELECT = `SELECT f.id, f.number, f.ref_no, f.direction, f.status, f.from_number, f.to_number, f.organization, f.attention, f.subject, f.pages, f.pages_sent, f.urgent, f.matter_id,
  f.sender_id, f.assigned_id, f.read_at, f.assigned_at, f.processed_at, f.box_status, f.failure_category, f.failure_reason, f.attempts, f.next_retry_at, f.deadline,
  f.escalated_at, f.resolved_at, f.legal_hold, f.scheduled_at, f.created_by, f.submitted_at, f.completed_at, f.received_at, f.created_at, f.updated_at,
  COALESCE(f.received_at, f.submitted_at, f.created_at) AS at, mt.file_number, c.last_name AS client_last, c.first_name AS client_first, s.name AS sender_name, a.name AS assigned_name
  FROM fax_records f LEFT JOIN matters mt ON mt.id = f.matter_id LEFT JOIN clients c ON c.id = mt.client_id LEFT JOIN members s ON s.id = f.sender_id LEFT JOIN members a ON a.id = f.assigned_id`;

/* ---------------- Overview ---------------- */
fax.get('/fax/meta', async c => {
  const { m, s, role, db } = await who(c);
  const p = providerFor(c.env);
  const unread = await db.prepare(`SELECT COUNT(*) AS n FROM fax_records f WHERE f.org = ?2 AND f.direction = 'in' AND f.read_at IS NULL AND ${visibleWhere(role)}`).bind(m.id, ORG).first<number>('n');
  return c.json({
    role, unread, faxNumber: s.faxNumber, coverDefaults: { firmName: s.firmName },
    provider: p?.name ?? null, providerReady: !!p && p.ready(c.env).ok && !!s.faxNumber, simulated: p?.name === 'simulated', boxConnected: boxConfigured(c.env),
  });
});

fax.get('/fax/dashboard', async c => {
  const { m, s, role, db } = await who(c);
  const today = torontoDate();
  const { start } = dayBounds(today, today);
  const vis = visibleWhere(role);
  const counts = await db.prepare(`SELECT
      SUM(f.direction = 'in' AND f.received_at >= ?3) AS received_today,
      SUM(f.direction = 'out' AND f.status = 'Delivered' AND f.completed_at >= ?3) AS sent_today,
      SUM(f.direction = 'in' AND f.read_at IS NULL) AS unread,
      SUM(f.direction = 'in' AND f.status = 'Received' AND f.assigned_id IS NULL AND f.processed_at IS NULL) AS unassigned,
      SUM(f.direction = 'out' AND f.status IN ('Queued', 'Sending', 'Retrying')) AS pending,
      SUM(f.direction = 'out' AND f.status IN ('Failed', 'Unknown') AND f.resolved_at IS NULL) AS failed,
      SUM(f.status = 'Draft') AS drafts
    FROM fax_records f WHERE f.org = ?2 AND ${vis}`).bind(m.id, ORG, start).first<Row>();
  const { results: recent } = await db.prepare(`${LIST_SELECT} WHERE f.org = ?2 AND f.status <> 'Draft' AND ${vis} ORDER BY at DESC LIMIT 25`).bind(m.id, ORG).all<Row>();
  const spend = role === 'management' ? await monthSpend(db, s) : null;
  return c.json({ counts: toApi(counts), recent: rowsToApi(recent), spend });
});

/* ---------------- Lists ---------------- */
const BOXES: Record<string, string> = {
  inbox: "f.direction = 'in'",
  sent: "f.direction = 'out' AND f.status <> 'Draft'",
  outbox: "f.direction = 'out' AND f.status IN ('Queued', 'Sending', 'Retrying')",
  failed: "f.direction = 'out' AND f.status IN ('Failed', 'Unknown') AND f.resolved_at IS NULL",
  drafts: "f.status = 'Draft'",
  all: "f.status <> 'Draft'",
};
const FILTERS: Record<string, string> = {
  unread: 'f.read_at IS NULL', unassigned: 'f.assigned_id IS NULL AND f.processed_at IS NULL', assigned: 'f.assigned_id IS NOT NULL AND f.processed_at IS NULL',
  processed: 'f.processed_at IS NOT NULL', filed: "f.box_status = 'Filed'", delivered: "f.status = 'Delivered'", pending: "f.status IN ('Queued', 'Sending', 'Retrying')",
  failed: "f.status IN ('Failed', 'Unknown') AND f.resolved_at IS NULL",
};
fax.get('/faxes', async c => {
  const { m, role, db } = await who(c);
  const q = c.req.query();
  const where = [`f.org = ?2`, visibleWhere(role), BOXES[q.box ?? 'all'] ?? BOXES.all];
  const binds: unknown[] = [m.id, ORG];
  const add = (sql: string, ...v: unknown[]) => { where.push(sql.replace(/\?/g, () => `?${binds.push(v.shift()) && binds.length}`)); };
  if (q.filter && FILTERS[q.filter]) where.push(FILTERS[q.filter]);
  if (q.direction === 'in' || q.direction === 'out') add('f.direction = ?', q.direction);
  if (q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from)) add('COALESCE(f.received_at, f.submitted_at, f.created_at) >= ?', dayBounds(q.from, q.from).start);
  if (q.to && /^\d{4}-\d{2}-\d{2}$/.test(q.to)) add('COALESCE(f.received_at, f.submitted_at, f.created_at) < ?', dayBounds(q.to, q.to).end);
  if (q.employee) add('(f.sender_id = ? OR f.assigned_id = ?)', q.employee, q.employee);
  if (q.matterId) add('f.matter_id = ?', q.matterId);
  if (q.clientId) add('mt.client_id = ?', q.clientId);
  if (q.q?.trim()) {
    const t = `%${q.q.trim().replace(/[%_]/g, '')}%`, digits = q.q.replace(/\D/g, '');
    add(`(f.organization LIKE ? OR f.subject LIKE ? OR f.attention LIKE ? OR mt.file_number LIKE ? OR printf('%06d', f.ref_no) LIKE ?${digits.length >= 3 ? ' OR f.to_number LIKE ? OR f.from_number LIKE ?' : ''})`,
      t, t, t, t, t, ...(digits.length >= 3 ? [`%${digits}%`, `%${digits}%`] : []));
  }
  const sort = q.sort === 'oldest' ? 'at ASC' : 'at DESC';
  const { results } = await db.prepare(`${LIST_SELECT} WHERE ${where.join(' AND ')} ORDER BY ${sort} LIMIT 1000`).bind(...binds).all<Row>();
  return c.json({ faxes: rowsToApi(results) });
});

/* ---------------- Drafts ---------------- */
const optId = z.string().trim().min(1).nullable().default(null);
const DraftSchema = z.object({
  toNumber: text(40), organization: text(200), attention: text(200), subject: text(300), message: text(1500),
  urgent: z.boolean().default(false), coverSheet: z.boolean().default(true), matterId: optId, contactId: optId,
  deadline: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'must be a date and time'), z.literal('')]).default(''),
});
async function checkRefs(db: D1Database, v: { matterId: string | null; contactId: string | null }) {
  if (v.matterId && !(await db.prepare('SELECT 1 FROM matters WHERE id = ?').bind(v.matterId).first())) fail(400, 'That matter wasn’t found.');
  if (v.contactId && !(await db.prepare('SELECT 1 FROM fax_contacts WHERE id = ? AND org = ?').bind(v.contactId, ORG).first())) fail(400, 'That contact wasn’t found.');
}
/** Numbers are stored in E.164 when they're valid; a draft may hold an unfinished number until it's sent. */
const storeNumber = (n: string) => toE164(n) || n.trim();

fax.post('/faxes', async c => {
  const { m, s, db } = await who(c);
  const v = await body(c, DraftSchema.partial());
  const d = DraftSchema.parse({ ...v });
  await checkRefs(db, d);
  const id = newId(), t = nowIso();
  const refNo = nextRefSync(db);
  db.prepare(`INSERT INTO fax_records (id, org, ref_no, direction, status, from_number, to_number, organization, attention, subject, message, urgent, cover_sheet, contact_id, matter_id,
      deadline, sender_id, created_by, created_at, updated_at) VALUES (?, ?, ?, 'out', 'Draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, ORG, refNo, s.faxNumber, storeNumber(d.toNumber), d.organization, d.attention, d.subject, d.message, d.urgent, d.coverSheet, d.contactId, d.matterId, d.deadline, m.id, m.id, t, t).exec();
  await faxAudit(c.env, m.id, id, 'Draft created', `Ref ${refLabel(refNo)}`);
  return c.json({ id, refNo }, 201);
});

fax.get('/faxes/:id', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  const db = x.db;
  if (f.direction === 'in' && !f.read_at) {
    await db.prepare('UPDATE fax_records SET read_at = ? WHERE id = ? AND read_at IS NULL').bind(nowIso(), f.id).run();
    await faxAudit(c.env, x.m.id, f.id, 'Opened', 'First opened');
    f.read_at = nowIso();
  }
  const [row, docs, attempts, events, assignments, log] = await Promise.all([
    db.prepare(`${LIST_SELECT} WHERE f.id = ?`).bind(f.id).first<Row>(),
    db.prepare("SELECT id, kind, position, file_name, content_type, size, pages, source_pages, source_type, page_ops, scan_status, scan_detail, sha256, created_at FROM fax_documents WHERE fax_id = ? ORDER BY kind = 'upload' DESC, position, created_at").bind(f.id).all<Row>(),
    db.prepare('SELECT t.*, m.name AS requested_name FROM fax_transmissions t LEFT JOIN members m ON m.id = t.requested_by WHERE t.fax_id = ? ORDER BY attempt').bind(f.id).all<Row>(),
    db.prepare('SELECT event_type, event_id, occurred_at, received_at, processed_at, error FROM fax_events WHERE fax_id = ? ORDER BY COALESCE(occurred_at, received_at)').bind(f.id).all<Row>(),
    db.prepare('SELECT x.*, a.name AS assigned_name, b.name AS by_name, mt.file_number FROM fax_assignments x LEFT JOIN members a ON a.id = x.assigned_id LEFT JOIN members b ON b.id = x.assigned_by LEFT JOIN matters mt ON mt.id = x.matter_id WHERE x.fax_id = ? ORDER BY x.created_at').bind(f.id).all<Row>(),
    db.prepare('SELECT l.seq, l.at, l.action, l.detail, m.name AS actor_name FROM fax_audit_logs l LEFT JOIN members m ON m.id = l.actor_id WHERE l.fax_id = ? ORDER BY l.seq').bind(f.id).all<Row>(),
  ]);
  const contact = f.contact_id ? await db.prepare('SELECT * FROM fax_contacts WHERE id = ?').bind(f.contact_id).first<Row>() : null;
  const cat = f.failure_category as FailureCategory;
  return c.json({
    fax: { ...toApi<Row>(row), message: f.message, coverSheet: !!f.cover_sheet, contactId: f.contact_id, notes: f.notes, finalHash: f.final_hash, provider: f.provider, providerRef: f.provider_ref,
      boxLink: f.box_link, boxError: f.box_error, resolvedNote: f.resolved_note, processedBy: f.processed_by, rev: f.rev,
      failureLabel: cat ? CATEGORY_LABEL[cat] : '', failureAction: cat ? CATEGORY_ACTION[cat] : '', boxNames: boxNames(f) },
    contact: contact ? toApi(contact) : null,
    documents: rowsToApi(docs.results), attempts: rowsToApi(attempts.results), events: rowsToApi(events.results), assignments: rowsToApi(assignments.results), log: rowsToApi(log.results),
    can: permissions(x.m, x.role, f),
  });
});

fax.patch('/faxes/:id', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (!canEditDraft(x.m, x.role, f)) fail(403, f.status === 'Draft' ? 'Only the person who started this draft can change it.' : 'A fax can’t be changed once it has been sent. Use Duplicate as draft instead.');
  const v = await body(c, DraftSchema.extend({ rev }));
  await checkRefs(x.db, v);
  const r = await x.db.prepare(`UPDATE fax_records SET to_number = ?, organization = ?, attention = ?, subject = ?, message = ?, urgent = ?, cover_sheet = ?, contact_id = ?, matter_id = ?, deadline = ?,
      updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ? AND status = 'Draft'`)
    .bind(storeNumber(v.toNumber), v.organization, v.attention, v.subject, v.message, v.urgent, v.coverSheet, v.contactId, v.matterId, v.deadline, nowIso(), f.id, v.rev).run();
  if (!r.meta.changes) fail(409, 'This draft was changed since you opened it. Refresh and try again.');
  return c.json({ ok: true });
});

/** Notes on any fax; the sender's name on an incoming one; the deadline on an outgoing one. */
fax.patch('/faxes/:id/details', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  const v = await body(c, z.object({ notes: text(4000), organization: text(200), deadline: DraftSchema.shape.deadline, rev }));
  const r = await x.db.prepare(`UPDATE fax_records SET notes = ?, organization = CASE WHEN direction = 'in' THEN ? ELSE organization END,
      deadline = CASE WHEN direction = 'out' THEN ? ELSE deadline END, escalated_at = CASE WHEN direction = 'out' AND deadline <> ? THEN NULL ELSE escalated_at END,
      updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`).bind(v.notes, v.organization, v.deadline, v.deadline, nowIso(), f.id, v.rev).run();
  if (!r.meta.changes) fail(409, 'This fax was changed since you opened it. Refresh and try again.');
  await faxAudit(c.env, x.m.id, f.id, 'Details updated', [v.notes !== f.notes && 'notes', f.direction === 'in' && v.organization !== f.organization && `sender name “${v.organization}”`, f.direction === 'out' && v.deadline !== f.deadline && `deadline ${v.deadline || 'cleared'}`].filter(Boolean).join(', '));
  return c.json({ ok: true });
});

/* ---------------- Documents ---------------- */
fax.post('/faxes/:id/documents', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (!canEditDraft(x.m, x.role, f)) fail(403, 'Documents can only be added to your own draft.');
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) fail(400, 'The file is empty.');
  if (bytes.length > MAX_FAX_FILE_BYTES) fail(413, 'Files can be up to 20 MB each.');
  let name = '';
  try { name = decodeURIComponent(c.req.header('x-file-name') || ''); } catch { /* default below */ }
  name = name.replace(/[\u0000-\u001f\\/:*?"<>|]+/g, ' ').trim().slice(0, 150) || 'document.pdf';
  const count = await x.db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS p FROM fax_documents WHERE fax_id = ? AND kind = 'upload'").bind(f.id).first<Row>();
  if (Number(count!.n) >= 20) fail(400, 'A fax can have up to 20 documents.');
  const kind = faxFileKind(bytes, name);
  // The original file is scanned before anything opens it (when a scanner is configured; if it is and can't scan, the file is refused).
  const hash = await sha256Hex(bytes);
  let scan: ScanResult = { status: '', detail: '' };
  try { scan = await scanBytes(c.env, bytes); }
  catch (e) { fail(400, `${(e as Error).message} The file wasn’t added; try again in a minute.`); }
  if (scan.status === 'Infected') {
    await faxAudit(c.env, x.m.id, f.id, 'Upload refused: virus found', `${name} (${scan.detail}; sha256 ${hash.slice(0, 16)}…)`);
    fail(415, `The virus scanner found a threat in ${name} (${scan.detail}). It wasn’t added. Don’t open the file; tell management.`);
  }
  const { pdf, pages } = await normalizeUpload(bytes, kind, c.env);
  const id = newId();
  // The original upload's fingerprint is kept with the converted copy, so the submitted version can be traced to it.
  await x.db.prepare(`INSERT INTO fax_documents (id, org, fax_id, kind, position, file_name, content_type, size, pages, source_pages, source_type, sha256, data, scan_status, scan_detail, uploaded_by, created_at)
      VALUES (?, ?, ?, 'upload', ?, ?, 'application/pdf', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, ORG, f.id, Number(count!.p) + 1, name, pdf.length, pages, pages, kind.type === 'office' ? kind.ext : kind.type.split('/')[1], hash, pdf, scan.status, scan.detail, x.m.id, nowIso()).run();
  await x.db.prepare('UPDATE fax_records SET updated_at = ? WHERE id = ?').bind(nowIso(), f.id).run();
  await faxAudit(c.env, x.m.id, f.id, 'Document added', `${name} (${pages} pages${kind.type !== 'application/pdf' ? `, converted from ${kind.ext.toUpperCase()}` : ''}${scan.status ? `, virus scan ${scan.status}` : ''}, sha256 ${hash.slice(0, 16)}…)`);
  return c.json({ id, pages }, 201);
});

/** Choose, order and rotate the pages of one document. Every page index refers to the document as uploaded. */
fax.post('/faxes/:id/documents/:docId/pages', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (!canEditDraft(x.m, x.role, f)) fail(403, 'Only the draft’s author can change its pages.');
  const d = await x.db.prepare("SELECT file_name, source_pages FROM fax_documents WHERE id = ? AND fax_id = ? AND kind = 'upload'").bind(c.req.param('docId'), f.id).first<Row>();
  if (!d) fail(404, 'Document not found.');
  const { ops } = await body(c, z.object({ ops: z.array(z.object({ p: z.number().int().min(0), r: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]) })).max(350).nullable() }));
  if (ops && !ops.length) fail(400, 'Keep at least one page, or remove the whole document.');
  if (ops?.some(o => o.p >= d!.source_pages)) fail(400, 'That page isn’t in the document.');
  const identity = !ops || (ops.length === d!.source_pages && ops.every((o, i) => o.p === i && o.r === 0));
  await x.db.prepare('UPDATE fax_documents SET page_ops = ?, pages = ? WHERE id = ?').bind(identity ? null : JSON.stringify(ops), identity ? d!.source_pages : ops!.length, c.req.param('docId')).run();
  await faxAudit(c.env, x.m.id, f.id, 'Pages changed', `${d!.file_name}: ${identity ? 'all pages as uploaded' : `${ops!.length} of ${d!.source_pages} pages${ops!.some(o => o.r) ? ', some rotated' : ''}`}`);
  return c.json({ ok: true });
});

fax.post('/faxes/:id/documents/order', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (!canEditDraft(x.m, x.role, f)) fail(403, 'Only the draft’s author can reorder its documents.');
  const { ids } = await body(c, z.object({ ids: z.array(z.string()).max(20) }));
  await x.db.batch(ids.map((id, i) => x.db.prepare("UPDATE fax_documents SET position = ? WHERE id = ? AND fax_id = ? AND kind = 'upload'").bind(i + 1, id, f.id)));
  return c.json({ ok: true });
});

fax.post('/faxes/:id/documents/:docId/delete', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (!canEditDraft(x.m, x.role, f)) fail(403, 'Only the draft’s author can remove its documents.');
  const doc = await x.db.prepare("SELECT file_name FROM fax_documents WHERE id = ? AND fax_id = ? AND kind = 'upload'").bind(c.req.param('docId'), f.id).first<string>('file_name');
  if (!doc) fail(404, 'Document not found.');
  await x.db.prepare('DELETE FROM fax_documents WHERE id = ?').bind(c.req.param('docId')).run();
  await faxAudit(c.env, x.m.id, f.id, 'Document removed', doc!);
  return c.json({ ok: true });
});

const pdfResponse = (bytes: Uint8Array, name: string, download: boolean) => new Response(bytes, {
  headers: {
    'content-type': 'application/pdf', 'content-disposition': `${download ? 'attachment' : 'inline'}; filename="fax.pdf"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; object-src 'self'; frame-ancestors 'self'", 'x-frame-options': 'SAMEORIGIN',
  },
});

fax.get('/faxes/:id/documents/:docId', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  const d = await x.db.prepare('SELECT file_name, data, scan_status FROM fax_documents WHERE id = ? AND fax_id = ?').bind(c.req.param('docId'), f.id).first<Row>();
  if (!d) fail(404, 'Document not found.');
  if (d!.scan_status === 'Infected') fail(403, 'The virus scanner flagged this document, so it can’t be opened.');
  return pdfResponse(d!.data, d!.file_name.replace(/\.\w+$/, '') + '.pdf', c.req.query('download') === '1');
});

/** The exact PDF that was (or, for a draft, would be) transmitted, cover sheet included. */
fax.get('/faxes/:id/pdf', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  const dl = c.req.query('download') === '1';
  if (f.status === 'Draft') {
    const { pdf } = await buildFaxPdf(c.env, x.s, f);
    return pdfResponse(pdf, `Fax_preview_${refLabel(f.ref_no)}.pdf`, dl);
  }
  if (!f.final_doc_id) fail(404, 'There’s no document for this fax. See the notes.');
  const d = await x.db.prepare('SELECT data, scan_status FROM fax_documents WHERE id = ?').bind(f.final_doc_id).first<Row>();
  if (d!.scan_status === 'Infected') fail(403, 'The virus scanner flagged this fax, so it can’t be opened or downloaded. Management has been told.');
  if (dl) await faxAudit(c.env, x.m.id, f.id, 'Downloaded', 'Fax PDF');
  return pdfResponse(d!.data, boxNames(f).doc, dl);
});

/** Page count and checks for the confirmation step, without sending anything. */
fax.get('/faxes/:id/check', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  const problems = draftProblems(f, x.s, c);
  const docs = await x.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(pages), 0) AS pages FROM fax_documents WHERE fax_id = ? AND kind = 'upload'").bind(f.id).first<Row>();
  if (!Number(docs!.n) && !(f.cover_sheet && f.message.trim())) problems.push('Add a document (or a cover sheet with a message).');
  const pages = Number(docs!.pages) + (f.cover_sheet ? 1 : 0);
  const matter = f.matter_id ? await x.db.prepare('SELECT m.file_number, c.last_name, c.first_name FROM matters m JOIN clients c ON c.id = m.client_id WHERE m.id = ?').bind(f.matter_id).first<Row>() : null;
  return c.json({
    problems, pages, toNumber: toE164(f.to_number), toDisplay: displayNumber(toE164(f.to_number) || f.to_number), matterId: f.matter_id,
    matter: matter ? `${matter.file_number} · ${[matter.last_name, matter.first_name].filter(Boolean).join(', ')}` : '', estUsd: Math.round(pages * x.s.costPerPageUsd * 1000) / 1000,
  });
});

function draftProblems(f: Row, s: FaxSettings, c: Context<AppEnv>) {
  const out: string[] = [];
  const p = providerFor(c.env);
  if (!p) out.push('Fax Centre isn’t connected to a carrier yet (FAX_PROVIDER isn’t set on the server).');
  else { const r = p.ready(c.env); if (!r.ok) out.push(`The carrier connection is missing: ${r.missing.join(', ')}.`); }
  if (!s.faxNumber) out.push('Management needs to set the firm’s fax number in Fax Centre › Settings.');
  if (!f.organization.trim()) out.push('Enter the recipient organization.');
  if (!f.subject.trim()) out.push('Enter a subject.');
  if (!toE164(f.to_number)) out.push(f.to_number ? `“${f.to_number}” isn’t a valid fax number. Use 10 digits for Canada and the US, or + and the country code.` : 'Enter the fax number.');
  return out;
}

/* ---------------- Sending ---------------- */
fax.post('/faxes/:id/send', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (!canEditDraft(x.m, x.role, f)) fail(403, f.status === 'Draft' ? 'Only the person who started this draft can send it.' : 'This fax has already been sent.');
  const v = await body(c, z.object({
    rev, confirm: z.object({ toNumber: z.string(), pages: z.number().int(), matterId: z.string().nullable() }), saveContact: z.boolean().default(false),
    scheduleAt: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'must be a date and time'), z.literal('')]).default(''),
  }));
  if (v.rev !== f.rev) fail(409, 'This draft was changed since you opened it. Check it again before sending.');
  const problems = draftProblems(f, x.s, c);
  if (problems.length) fail(400, problems[0]);
  const to = toE164(f.to_number);
  // A scheduled time is Toronto time; it must be at least two minutes away and no more than 30 days.
  let scheduledAt: string | null = null;
  if (v.scheduleAt) {
    const [d, hm] = v.scheduleAt.split('T');
    const when = nyInstant(d, Number(hm.slice(0, 2)), Number(hm.slice(3, 5)));
    if (Number.isNaN(when.getTime()) || when.getTime() < Date.now() + 2 * 60_000) fail(400, 'Choose a time at least a few minutes from now, or send it now.');
    if (when.getTime() > Date.now() + 30 * 86400_000) fail(400, 'A fax can be scheduled up to 30 days ahead.');
    scheduledAt = when.toISOString();
  }
  const { pdf, pages } = await buildFaxPdf(c.env, x.s, f, scheduledAt ?? undefined);
  if (v.confirm.toNumber !== to || v.confirm.pages !== pages || (v.confirm.matterId ?? null) !== (f.matter_id ?? null))
    fail(409, 'Something changed since you checked the fax (number, matter or page count). Check it again before sending.');
  const docId = newId(), hash = await sha256Hex(pdf), t = nowIso();
  await x.db.batch([
    x.db.prepare(`INSERT INTO fax_documents (id, org, fax_id, kind, file_name, content_type, size, pages, sha256, data, uploaded_by, created_at) VALUES (?, ?, ?, 'final', ?, 'application/pdf', ?, ?, ?, ?, ?, ?)`)
      .bind(docId, ORG, f.id, `Fax_OUT_${refLabel(f.ref_no)}.pdf`, pdf.length, pages, hash, pdf, x.m.id, t),
    x.db.prepare(`UPDATE fax_records SET status = 'Queued', to_number = ?, from_number = ?, sender_id = ?, pages = ?, final_doc_id = ?, final_hash = ?, scheduled_at = ?, updated_at = ?, rev = rev + 1
      WHERE id = ? AND status = 'Draft' AND rev = ?`).bind(to, x.s.faxNumber, x.m.id, pages, docId, hash, scheduledAt, t, f.id, v.rev),
  ]);
  const now = await x.db.prepare('SELECT status FROM fax_records WHERE id = ?').bind(f.id).first<string>('status');
  if (now !== 'Queued') { await x.db.prepare("DELETE FROM fax_documents WHERE id = ? AND kind = 'final'").bind(docId).run(); fail(409, 'This draft was changed or sent by someone else. Refresh and check it.'); }
  await faxAudit(c.env, x.m.id, f.id, scheduledAt ? 'Scheduled' : 'Sent for transmission', `To ${displayNumber(to)}; ${pages} pages;${scheduledAt ? ` goes out ${torontoDateTime(scheduledAt)};` : ''} final PDF sha256 ${hash}`);
  if (v.saveContact && !f.contact_id && !(await x.db.prepare('SELECT 1 FROM fax_contacts WHERE org = ? AND fax = ?').bind(ORG, to).first())) {
    const cid = newId();
    await x.db.prepare(`INSERT INTO fax_contacts (id, org, organization, contact, fax, last_verified, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`)
      .bind(cid, ORG, f.organization, f.attention, to, x.m.id, t, t).run();
    await x.db.prepare('UPDATE fax_records SET contact_id = ? WHERE id = ?').bind(cid, f.id).run();
  }
  if (!scheduledAt) {
    await submitOne(c.env, x.s, providerFor(c.env)!, f.id, x.m.id);
    void runFaxScheduler(c.env).catch(e => console.error('Fax processing failed', (e as Error).message));
  }
  return c.json({ ok: true, pages, hash, scheduledAt });
});

/** Take a scheduled fax back to a draft before its time comes (to change it or send it now). */
fax.post('/faxes/:id/unschedule', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (f.sender_id !== x.m.id && x.role !== 'management') fail(403, 'Only the sender or management can change a scheduled fax.');
  const t = nowIso();
  const r = await x.db.prepare(`UPDATE fax_records SET status = 'Draft', scheduled_at = NULL, final_doc_id = NULL, final_hash = '', pages = 0, updated_at = ?, rev = rev + 1
    WHERE id = ? AND status = 'Queued' AND scheduled_at > ?`).bind(t, f.id, new Date(Date.now() + 30_000).toISOString()).run();
  if (!r.meta.changes) fail(400, 'It’s too late: this fax is already being sent.');
  await x.db.prepare("DELETE FROM fax_documents WHERE fax_id = ? AND kind = 'final'").bind(f.id).run();
  await faxAudit(c.env, x.m.id, f.id, 'Unscheduled', 'Back to draft');
  return c.json({ ok: true });
});

fax.post('/faxes/:id/retry', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (f.direction !== 'out' || !canRetry(x.m, x.role, f)) fail(403, 'Only the sender, the assigned person, intake or management can resend this fax.');
  const { confirmUnknown } = await body(c, z.object({ confirmUnknown: z.boolean().default(false) }));
  if (!['Failed', 'Unknown', 'Cancelled'].includes(f.status)) fail(400, f.status === 'Delivered' ? 'This fax was delivered. Use Duplicate as draft to send it again.' : 'This fax is still being sent.');
  if (f.failure_category === 'invalid_number') fail(400, 'The number is wrong. Use Duplicate as draft, correct the number, and send it again.');
  if (f.status === 'Unknown' && !confirmUnknown) fail(409, 'This fax may have been delivered. Confirm with the recipient that it didn’t arrive before resending.');
  const p = providerFor(c.env);
  if (!p) fail(400, 'Fax Centre isn’t connected to a carrier yet.');
  const r = await x.db.prepare("UPDATE fax_records SET status = 'Queued', failure_reason = '', failure_category = '', resolved_at = NULL, next_retry_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ? AND status = ?").bind(nowIso(), f.id, f.status).run();
  if (!r.meta.changes) fail(409, 'This fax changed since you opened it. Refresh and try again.');
  await faxAudit(c.env, x.m.id, f.id, 'Resend requested', f.status === 'Unknown' ? 'Confirmed with the recipient that it wasn’t received' : `After: ${f.failure_reason}`);
  await submitOne(c.env, x.s, p!, f.id, x.m.id);
  void runFaxScheduler(c.env).catch(() => undefined);
  return c.json({ ok: true });
});

fax.post('/faxes/:id/cancel', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (!canRetry(x.m, x.role, f)) fail(403, 'You can’t cancel this fax.');
  // Only before it reaches the carrier (queued, or waiting for an automatic retry); the carrier can't recall a fax in progress.
  const r = await x.db.prepare("UPDATE fax_records SET status = 'Cancelled', next_retry_at = NULL, completed_at = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND status IN ('Queued', 'Retrying')").bind(nowIso(), nowIso(), f.id).run();
  if (!r.meta.changes) fail(400, 'It’s too late to cancel: the fax is already with the carrier.');
  await faxAudit(c.env, x.m.id, f.id, 'Cancelled', '');
  return c.json({ ok: true });
});

fax.post('/faxes/:id/resolve', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (!canRetry(x.m, x.role, f)) fail(403, 'You can’t resolve this fax.');
  const { note } = await body(c, z.object({ note: z.string().trim().min(1, 'Say how it was resolved.').max(1000) }));
  const r = await x.db.prepare("UPDATE fax_records SET resolved_at = ?, resolved_note = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND status IN ('Failed', 'Unknown', 'Cancelled') AND resolved_at IS NULL").bind(nowIso(), note, nowIso(), f.id).run();
  if (!r.meta.changes) fail(400, 'Only an unresolved failed fax can be marked resolved.');
  await faxAudit(c.env, x.m.id, f.id, 'Failure resolved', note);
  return c.json({ ok: true });
});

fax.post('/faxes/:id/duplicate', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (f.direction !== 'out') fail(400, 'Only an outgoing fax can be duplicated.');
  const id = newId(), t = nowIso();
  const refNo = nextRefSync(x.db);
  x.db.prepare(`INSERT INTO fax_records (id, org, ref_no, direction, status, from_number, to_number, organization, attention, subject, message, urgent, cover_sheet, contact_id, matter_id,
      sender_id, created_by, duplicated_from, created_at, updated_at) VALUES (?, ?, ?, 'out', 'Draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, ORG, refNo, x.s.faxNumber, f.to_number, f.organization, f.attention, f.subject, f.message, f.urgent, f.cover_sheet, f.contact_id, f.matter_id, x.m.id, x.m.id, f.id, t, t).exec();
  await x.db.prepare(`INSERT INTO fax_documents (id, org, fax_id, kind, position, file_name, content_type, size, pages, source_pages, source_type, page_ops, scan_status, scan_detail, sha256, data, uploaded_by, created_at)
    SELECT lower(hex(randomblob(16))), org, ?, 'upload', position, file_name, content_type, size, pages, source_pages, source_type, page_ops, scan_status, scan_detail, sha256, data, ?, ? FROM fax_documents WHERE fax_id = ? AND kind = 'upload'`).bind(id, x.m.id, t, f.id).run();
  await faxAudit(c.env, x.m.id, id, 'Draft created', `Duplicated from ${refLabel(f.ref_no)}`);
  return c.json({ id }, 201);
});

/* ---------------- Incoming: assign, process, file ---------------- */
fax.post('/faxes/:id/assign', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (f.direction !== 'in' || !canAssign(x.role)) fail(403, 'Intake staff and management assign incoming faxes.');
  const v = await body(c, z.object({ assignedId: optId, matterId: optId, note: text(1000), createTask: z.boolean().default(false), rev }));
  await checkRefs(x.db, { matterId: v.matterId, contactId: null });
  if (v.assignedId) {
    const a = await x.db.prepare('SELECT role, divisions, active FROM members WHERE id = ? AND removed_at IS NULL').bind(v.assignedId).first<Row>();
    if (!a || !a.active || (a.role !== 'Owner' && !JSON.parse(a.divisions).includes('jdco'))) fail(400, 'Choose an active staff member with JD&Co access.');
  }
  const t = nowIso();
  const r = await x.db.prepare(`UPDATE fax_records SET assigned_id = ?, matter_id = ?, assigned_at = CASE WHEN ? IS NULL THEN NULL ELSE ? END, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
    .bind(v.assignedId, v.matterId, v.assignedId, t, t, f.id, v.rev).run();
  if (!r.meta.changes) fail(409, 'This fax was changed since you opened it. Refresh and try again.');
  await x.db.prepare('INSERT INTO fax_assignments (id, fax_id, assigned_id, matter_id, note, assigned_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(newId(), f.id, v.assignedId, v.matterId, v.note, x.m.id, t).run();
  const [name, file] = await Promise.all([
    v.assignedId ? x.db.prepare('SELECT name FROM members WHERE id = ?').bind(v.assignedId).first<string>('name') : null,
    v.matterId ? x.db.prepare('SELECT file_number FROM matters WHERE id = ?').bind(v.matterId).first<string>('file_number') : null,
  ]);
  await faxAudit(c.env, x.m.id, f.id, 'Assigned', `${name ?? 'Unassigned'}${file ? `; matter ${file}` : ''}${v.note ? `; note: ${v.note}` : ''}`);
  if (v.assignedId && v.assignedId !== f.assigned_id) {
    if (v.createTask) {
      await x.db.prepare(`INSERT INTO personal_tasks (id, member_id, task_date, brand, title, status, due_date, notes, added_by, created_at, updated_at, rev) VALUES (?, ?, ?, 'JD&Co Law Firm', ?, 'Not started', '', ?, ?, ?, ?, 1)`)
        .bind(newId(), v.assignedId, businessDate(), `Review incoming fax ${refLabel(f.ref_no)}`, `Open Fax Centre › Inbox and find reference ${refLabel(f.ref_no)}.`, x.m.id, t, t).run();
    }
    if (v.assignedId !== x.m.id) await notify(c.env, x.s, {
      key: `assigned:${f.id}:${v.assignedId}:${t}`, faxId: f.id, kind: 'Assigned', to: [await memberEmail(x.db, v.assignedId)],
      subject: `Fax Assigned to You | ${f.pages} Pages | ${displayNumber(f.from_number) || 'Unknown number'}`, intro: `${x.m.name} assigned fax ${refLabel(f.ref_no)} to you.${v.note ? ` Note: ${v.note}` : ''}`,
      rows: [['Received', f.received_at ? new Date(f.received_at).toLocaleString('en-CA', { timeZone: 'America/Toronto' }) : ''], ['Pages', String(f.pages)], ['Reference', refLabel(f.ref_no)]],
      link: faxLink(c.env, `fax/${f.id}`),
    });
  }
  return c.json({ ok: true });
});

fax.post('/faxes/:id/processed', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (!permissions(x.m, x.role, f).process) fail(403, 'Only the assigned person, intake or management can mark this fax processed.');
  const { processed } = await body(c, z.object({ processed: z.boolean() }));
  await x.db.prepare('UPDATE fax_records SET processed_at = ?, processed_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ?').bind(processed ? nowIso() : null, processed ? x.m.id : null, nowIso(), f.id).run();
  await faxAudit(c.env, x.m.id, f.id, processed ? 'Marked processed' : 'Marked not processed', '');
  return c.json({ ok: true });
});

fax.post('/faxes/:id/file', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (!canFile(x.m, x.role, f)) fail(403, 'You can’t file this fax.');
  const { boxLink } = await body(c, z.object({ boxLink: httpsUrl }));
  if (boxLink) {
    if (!/^https:\/\/([\w-]+\.)?(app\.)?box\.com\//i.test(boxLink)) fail(400, 'Paste a Box link (https://app.box.com/…).');
    await x.db.prepare("UPDATE fax_records SET box_status = 'Filed', box_link = ?, box_error = '', updated_at = ?, rev = rev + 1 WHERE id = ?").bind(boxLink, nowIso(), f.id).run();
    await faxAudit(c.env, x.m.id, f.id, 'Filed in Box', `By hand: ${boxLink}`);
    return c.json({ ok: true });
  }
  const r = await fileInBox(c.env, x.s, f.id, x.m.id);
  if (!r.ok) fail(400, r.error);
  return c.json({ ok: true });
});

fax.get('/faxes/:id/confirmation', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (f.status === 'Draft') fail(400, 'A draft has no confirmation.');
  const pdf = await buildConfirmation(c.env, x.s, f);
  await faxAudit(c.env, x.m.id, f.id, 'Confirmation downloaded', '');
  return pdfResponse(pdf, boxNames(f).confirmation, c.req.query('download') === '1');
});

fax.post('/faxes/:id/legal-hold', async c => {
  const x = await who(c, ['management']);
  const f = await loadFax(c, c.req.param('id'), x);
  const { on } = await body(c, z.object({ on: z.boolean() }));
  await x.db.prepare('UPDATE fax_records SET legal_hold = ?, updated_at = ?, rev = rev + 1 WHERE id = ?').bind(on, nowIso(), f.id).run();
  await faxAudit(c.env, x.m.id, f.id, on ? 'Legal hold on' : 'Legal hold off', '');
  return c.json({ ok: true });
});

/** Drafts: their author or management. Anything else: Jasmine only, with a reason, never while on legal hold. */
fax.post('/faxes/:id/delete', async c => {
  const x = await who(c);
  const f = await loadFax(c, c.req.param('id'), x);
  if (!permissions(x.m, x.role, f).delete) fail(403, f.legal_hold ? 'This fax is on legal hold.' : 'Only Jasmine can delete a fax record.');
  const { reason } = await body(c, z.object({ reason: f.status === 'Draft' ? text(500) : z.string().trim().min(5, 'Give a reason for deleting this record.').max(500) }));
  const db = x.db;
  await faxAudit(c.env, x.m.id, f.id, f.status === 'Draft' ? 'Draft deleted' : 'Record deleted', `${refLabel(f.ref_no)} ${f.direction === 'in' ? 'from' : 'to'} ${displayNumber(f.direction === 'in' ? f.from_number : f.to_number)}${reason ? `; reason: ${reason}` : ''}`);
  await db.batch([
    db.prepare('UPDATE fax_events SET fax_id = NULL WHERE fax_id = ?').bind(f.id),
    db.prepare('UPDATE fax_notifications SET fax_id = NULL WHERE fax_id = ?').bind(f.id),
    db.prepare('UPDATE fax_records SET duplicated_from = NULL WHERE duplicated_from = ?').bind(f.id),
    db.prepare('DELETE FROM fax_assignments WHERE fax_id = ?').bind(f.id),
    db.prepare('DELETE FROM fax_transmissions WHERE fax_id = ?').bind(f.id),
    db.prepare('UPDATE fax_records SET final_doc_id = NULL WHERE id = ?').bind(f.id),
    db.prepare('DELETE FROM fax_documents WHERE fax_id = ?').bind(f.id),
    db.prepare('DELETE FROM fax_records WHERE id = ?').bind(f.id),
  ]);
  return c.json({ ok: true });
});

/* ---------------- Contacts ---------------- */
const CONTACT_CATEGORIES = ['Insurer', 'Adjuster', 'Medical provider', 'Counsel', 'Court', 'Government', 'Public adjuster', 'Lender', 'Vendor', 'Other'] as const;
const ContactSchema = z.object({
  organization: z.string().trim().min(1, 'is required').max(200), contact: text(200), department: text(200),
  fax: z.string().trim().min(1, 'is required').max(40), altFax: text(40), phone: text(40), email: optEmail,
  category: z.union([z.enum(CONTACT_CATEGORIES), z.literal('')]).default(''), jurisdiction: text(100),
  lastVerified: z.union([dateStr, z.literal('')]).default(''), notes: text(2000),
});
function contactNumbers(v: { fax: string; altFax: string }) {
  const fax = toE164(v.fax), alt = v.altFax ? toE164(v.altFax) : '';
  if (!fax) fail(400, 'The fax number isn’t valid. Use 10 digits for Canada and the US, or + and the country code.');
  if (v.altFax && !alt) fail(400, 'The alternate fax number isn’t valid.');
  return { fax, alt };
}
fax.get('/fax/contacts', async c => {
  const { db } = await who(c);
  const { results } = await db.prepare(`SELECT x.*, m.name AS created_by_name, (SELECT COUNT(*) FROM fax_records f WHERE f.contact_id = x.id AND f.status <> 'Draft') AS fax_count
    FROM fax_contacts x LEFT JOIN members m ON m.id = x.created_by WHERE x.org = ? ORDER BY x.organization, x.contact`).bind(ORG).all();
  return c.json({ contacts: rowsToApi(results), categories: CONTACT_CATEGORIES });
});
fax.post('/fax/contacts', async c => {
  const { m, db } = await who(c);
  const v = await body(c, ContactSchema);
  const { fax: n, alt } = contactNumbers(v);
  const id = newId(), t = nowIso();
  await db.prepare(`INSERT INTO fax_contacts (id, org, organization, contact, department, fax, alt_fax, phone, email, category, jurisdiction, last_verified, notes, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, ORG, v.organization, v.contact, v.department, n, alt, v.phone, v.email, v.category, v.jurisdiction, v.lastVerified, v.notes, m.id, t, t).run();
  await faxAudit(c.env, m.id, null, 'Contact added', `${v.organization} ${displayNumber(n)}`);
  return c.json({ id }, 201);
});
fax.patch('/fax/contacts/:id', async c => {
  const { m, db } = await who(c);
  const v = await body(c, ContactSchema.extend({ rev }));
  const { fax: n, alt } = contactNumbers(v);
  const r = await db.prepare(`UPDATE fax_contacts SET organization = ?, contact = ?, department = ?, fax = ?, alt_fax = ?, phone = ?, email = ?, category = ?, jurisdiction = ?, last_verified = ?, notes = ?,
    updated_at = ?, rev = rev + 1 WHERE id = ? AND org = ? AND rev = ?`).bind(v.organization, v.contact, v.department, n, alt, v.phone, v.email, v.category, v.jurisdiction, v.lastVerified, v.notes, nowIso(), c.req.param('id'), ORG, v.rev).run();
  if (!r.meta.changes) fail(409, 'This contact was changed since you opened it. Refresh and try again.');
  await faxAudit(c.env, m.id, null, 'Contact updated', `${v.organization} ${displayNumber(n)}`);
  return c.json({ ok: true });
});
fax.post('/fax/contacts/:id/delete', async c => {
  const { m, db } = await who(c);
  if (!isOwner(m)) fail(403, 'Only Jasmine can permanently delete records. Archive it instead.');
  const x = await db.prepare('SELECT organization, fax FROM fax_contacts WHERE id = ? AND org = ?').bind(c.req.param('id'), ORG).first<Row>();
  if (!x) fail(404, 'Contact not found.');
  await db.batch([db.prepare('UPDATE fax_records SET contact_id = NULL WHERE contact_id = ?').bind(c.req.param('id')), db.prepare('DELETE FROM fax_contacts WHERE id = ?').bind(c.req.param('id'))]);
  await faxAudit(c.env, m.id, null, 'Contact deleted', `${x!.organization} ${displayNumber(x!.fax)}`);
  return c.json({ ok: true });
});

/* ---------------- Reports (management) ---------------- */
function period(c: Context<AppEnv>) {
  const today = torontoDate();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(c.req.query('from') ?? '') ? c.req.query('from')! : monthStart(today);
  const to = /^\d{4}-\d{2}-\d{2}$/.test(c.req.query('to') ?? '') ? c.req.query('to')! : today;
  if (to < from) fail(400, 'The end date is before the start date.');
  return { from, to };
}
fax.get('/fax/reports', async c => {
  const { s, db } = await who(c, ['management']);
  const { from, to } = period(c);
  const d = await reportData(db, s, from, to);
  return c.json({ ...d, people: rowsToApi(d.people), log: rowsToApi(d.log) });
});
fax.get('/fax/reports.csv', async c => {
  const { m, s, db } = await who(c, ['management']);
  const { from, to } = period(c);
  const d = await reportData(db, s, from, to);
  const tz = (v: string | null) => (v ? new Date(v).toLocaleString('en-CA', { timeZone: 'America/Toronto', hour12: false }) : '');
  const head = ['Reference', 'Direction', 'Status', 'From number', 'To number', 'Organization', 'Subject', 'File no.', 'Sent by', 'Assigned to', 'Pages', 'Pages transmitted', 'Attempts', 'Submitted (Toronto)', 'Completed (Toronto)', 'Received (Toronto)', 'Processed (Toronto)', 'Box', 'Failure', 'Outstanding'];
  const rows = d.log.map(r => [refLabel(r.ref_no), r.direction === 'in' ? 'Incoming' : 'Outgoing', r.status, displayNumber(r.from_number), displayNumber(r.to_number), r.organization, r.subject, r.file_number ?? '',
    r.sender_name ?? '', r.assigned_name ?? '', r.pages, r.pages_sent ?? '', r.attempts, tz(r.submitted_at), tz(r.completed_at), tz(r.received_at), tz(r.processed_at), r.box_status, r.failure_reason, r.outstanding]);
  await faxAudit(c.env, m.id, null, 'Report exported', `${from} to ${to}`);
  const csv = '﻿' + [head, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n');
  return new Response(csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="fax-report-${from}-to-${to}.csv"`, 'cache-control': 'no-store' } });
});

/* ---------------- Settings and audit (management) ---------------- */
const emails = z.array(z.string().trim().email('must be valid email addresses')).max(20);
const SettingsSchema = z.object({
  faxNumber: z.string().trim().max(40), senderName: text(128), firmName: z.string().trim().min(1).max(200), address: text(300), phone: text(40), website: text(200),
  confidentiality: z.string().trim().min(20, 'needs the full notice').max(1200), managementEmails: emails, intakeEmails: emails, intakeMemberIds: z.array(z.string()).max(30),
  notifyFromEmail: optEmail, notifyFromName: text(100), unassignedReminderHours: z.number().int().min(0).max(72), dailyReport: z.boolean(), dailyReportHour: z.number().int().min(0).max(23),
  monthlyReport: z.boolean(), maxAutoRetries: z.number().int().min(0).max(5), retryBusyMinutes: z.number().int().min(1).max(240), retryNoAnswerMinutes: z.number().int().min(1).max(240),
  retryNetworkMinutes: z.number().int().min(1).max(240), statusCheckMinutes: z.number().int().min(10).max(240), boxFolderName: z.string().trim().min(1).max(100),
  retentionYears: z.number().int().min(1).max(50), costPerPageUsd: z.number().min(0).max(1), numberMonthlyUsd: z.number().min(0).max(100), spendAlertsUsd: z.array(z.number().positive().max(100000)).max(6),
  rev: z.number().int().min(0),
});
fax.get('/fax/settings', async c => {
  const { s, db } = await who(c, ['management']);
  const p = providerFor(c.env);
  const [pending, lastEvent, failedNotices, logo] = await Promise.all([
    db.prepare('SELECT COUNT(*) AS n FROM fax_events WHERE processed_at IS NULL').first<number>('n'),
    db.prepare('SELECT MAX(received_at) AS at FROM fax_events').first<string>('at'),
    db.prepare("SELECT COUNT(*) AS n FROM fax_notifications WHERE status IN ('Failed', 'Skipped') AND created_at >= ?").bind(new Date(Date.now() - 7 * 86400000).toISOString()).first<number>('n'),
    db.prepare("SELECT id, file_name FROM fax_documents WHERE org = ? AND kind = 'logo' ORDER BY created_at DESC LIMIT 1").bind(ORG).first<Row>(),
  ]);
  return c.json({
    settings: s, defaults: DEFAULT_SETTINGS, logo: logo ? toApi(logo) : null,
    health: {
      provider: p?.name ?? null, missing: p ? p.ready(c.env).missing : ['FAX_PROVIDER'], webhookUrl: `${(c.env.PUBLIC_BASE_URL || '').replace(/\/$/, '')}/hooks/fax/${p?.name ?? 'telnyx'}`,
      pendingEvents: pending, lastEventAt: lastEvent, box: boxConfigured(c.env), scanner: scannerConfigured(c.env), emailIssuesThisWeek: failedNotices,
    },
  });
});
fax.put('/fax/settings', async c => {
  const { m, s, db } = await who(c, ['management']);
  const v = await body(c, SettingsSchema);
  const faxNumber = v.faxNumber ? toE164(v.faxNumber) : '';
  if (v.faxNumber && !faxNumber) fail(400, 'The firm fax number isn’t valid.');
  const { rev: r, ...data } = { ...v, faxNumber };
  const t = nowIso();
  const res = s.rev === 0
    ? await db.prepare('INSERT OR IGNORE INTO fax_settings (org, data, updated_by, updated_at) VALUES (?, ?, ?, ?)').bind(ORG, JSON.stringify(data), m.id, t).run()
    : await db.prepare('UPDATE fax_settings SET data = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE org = ? AND rev = ?').bind(JSON.stringify(data), m.id, t, ORG, r).run();
  if (!res.meta.changes || r !== s.rev) fail(409, 'Settings were changed by someone else since you opened them. Refresh and try again.');
  const changed = (Object.keys(data) as (keyof typeof data)[]).filter(k => JSON.stringify(data[k]) !== JSON.stringify(s[k as keyof FaxSettings]));
  await faxAudit(c.env, m.id, null, 'Settings changed', changed.join(', ') || 'no changes');
  return c.json({ ok: true });
});
fax.post('/fax/settings/logo', async c => {
  const { m, db } = await who(c, ['management']);
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length || bytes.length > 2 * 1024 * 1024) fail(413, 'The logo must be a PNG or JPG up to 2 MB.');
  const png = bytes[0] === 0x89 && bytes[1] === 0x50, jpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  if (!png && !jpg) fail(415, 'The logo must be a PNG or JPG.');
  let name = 'logo';
  try { name = decodeURIComponent(c.req.header('x-file-name') || 'logo').slice(0, 150); } catch { /* keep default */ }
  await db.prepare(`INSERT INTO fax_documents (id, org, kind, file_name, content_type, size, sha256, data, uploaded_by, created_at) VALUES (?, ?, 'logo', ?, ?, ?, ?, ?, ?, ?)`)
    .bind(newId(), ORG, name, png ? 'image/png' : 'image/jpeg', bytes.length, await sha256Hex(bytes), bytes, m.id, nowIso()).run();
  await faxAudit(c.env, m.id, null, 'Cover sheet logo changed', name);
  return c.json({ ok: true });
});
fax.get('/fax/settings/logo', async c => {
  const { db } = await who(c);
  const l = await db.prepare("SELECT data, content_type FROM fax_documents WHERE org = ? AND kind = 'logo' ORDER BY created_at DESC LIMIT 1").bind(ORG).first<Row>();
  if (!l) fail(404, 'No logo yet.');
  return new Response(l!.data, { headers: { 'content-type': l!.content_type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
});
fax.get('/fax/settings/sample-cover', async c => {
  const { m, s } = await who(c, ['management']);
  const sample = { id: 'sample', ref_no: 0, organization: 'Sample Insurance Company', attention: 'Claims Department', to_number: '+14165550101', sender_id: m.id, created_by: m.id, matter_id: null,
    subject: 'Sample subject', message: 'This is how the cover sheet will look. The message typed on the Send Fax page appears here.', urgent: 1, cover_sheet: 1 };
  const { pdf } = await buildFaxPdf(c.env, s, sample);
  return pdfResponse(pdf, 'Sample_cover_sheet.pdf', false);
});

fax.get('/fax/audit', async c => {
  const { db } = await who(c, ['management']);
  const { results } = await db.prepare(`SELECT l.seq, l.at, l.action, l.detail, l.fax_id, f.ref_no, m.name AS actor_name FROM fax_audit_logs l LEFT JOIN members m ON m.id = l.actor_id
    LEFT JOIN fax_records f ON f.id = l.fax_id WHERE l.org = ? ORDER BY l.seq DESC LIMIT 500`).bind(ORG).all();
  const { results: notices } = await db.prepare('SELECT kind, subject, status, error, recipients, created_at FROM fax_notifications WHERE org = ? ORDER BY created_at DESC LIMIT 100').bind(ORG).all();
  return c.json({ log: rowsToApi(results), chain: await verifyAuditChain(db), notices: rowsToApi(notices) });
});

/* ---------------- Development: simulate an incoming fax ---------------- */
fax.post('/fax/simulate/incoming', async c => {
  const { m } = await who(c, ['management']);
  if (c.env.ENVIRONMENT !== 'development' || c.env.FAX_PROVIDER !== 'simulated') fail(404, 'Not found.');
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  const { pdf, pages } = await normalizeUpload(bytes, faxFileKind(bytes, 'x.pdf'));
  const s = await loadSettings(c.env.DB);
  const from = toE164(c.req.header('x-fax-from') || '') || '+14165550199';
  simulateIncoming(pdf, from, s.faxNumber || '+14165550100', pages);
  await runFaxScheduler(c.env);
  await faxAudit(c.env, m.id, null, 'Simulated incoming fax', `From ${displayNumber(from)}`);
  return c.json({ ok: true });
});
