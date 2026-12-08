import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  PUB_CHECKLIST, PUB_FILE_CATEGORIES, PUB_FORMAT_STATUSES, PUB_FORMATS, PUB_MANUSCRIPT_CATEGORIES, PUB_MARKETPLACES, PUB_PRIORITIES,
  PUB_STATUSES, PUB_STATUS_NAMES, PUB_UNASSIGNED_OK, type PubStatus,
} from '../../shared/constants';
import { providerReady, sendNotice } from '../email/mail';
import type { AppEnv, Env, Member } from '../env';
import { EPUB, fileResponse, readUpload } from '../files';
import { checkStaff, hasDivision, isAdmin } from '../policy';
import { audit, body, businessDate, csvCell, fail, httpsUrl, newId, nowIso, optDate, rev, rowsToApi, text, toApi } from '../util';

/**
 * JD Publishing › Publishing Studio: every book from manuscript through formatting, feedback, approval and KDP to later editions.
 * People with the JD Publishing division use all of it. People with only the Marketing division see the published library,
 * the release calendar and approved promotional files. Unpublished manuscripts are never shown to anyone else.
 */
export const studio = new Hono<AppEnv>();

type Row = Record<string, any>;
type Db = D1Database;
const MAX_STUDIO_FILE_BYTES = 20 * 1024 * 1024;
const CATEGORY_IDS = PUB_FILE_CATEGORIES.map(c => c[0]) as [string, ...string[]];
const categoryName = (id: string) => PUB_FILE_CATEGORIES.find(c => c[0] === id)?.[1] ?? id;
const roleOf = (s: string) => PUB_STATUSES.find(x => x[0] === s)?.[1] ?? null;
const pad = (n: number) => String(n).padStart(2, '0');
const versionLabel = (n: number | null | undefined) => (n ? `V${pad(n)}` : '');

/* ---------------- Access ---------------- */
export const studioAccess = (m: Member): 'full' | 'marketing' | null => (hasDivision(m, 'publishing') ? 'full' : hasDivision(m, 'marketing') ? 'marketing' : null);
function requireStudio(c: Context<AppEnv>) {
  const m = c.get('member');
  if (studioAccess(m) !== 'full') fail(403, 'The Publishing Studio needs access to JD Publishing.');
  return m;
}
studio.use('*', async (c, next) => {
  if (!studioAccess(c.get('member'))) fail(403, 'The Publishing Studio needs access to JD Publishing.');
  await next();
});

/* ---------------- Settings and people ---------------- */
type Settings = { authorId: string | null; productionId: string | null; notifyFromEmail: string; authorName: string; productionName: string };
export async function loadSettings(db: Db): Promise<Settings> {
  const s = await db.prepare(`SELECT s.author_id, s.production_id, s.notify_from_email, a.name AS author_name, p.name AS production_name,
      (SELECT id FROM members WHERE role = 'Owner') AS owner_id, (SELECT name FROM members WHERE role = 'Owner') AS owner_name
    FROM pub_settings s LEFT JOIN members a ON a.id = s.author_id LEFT JOIN members p ON p.id = s.production_id WHERE s.id = 1`).first<Row>();
  return {
    authorId: s?.author_id ?? s?.owner_id ?? null, authorName: s?.author_name ?? s?.owner_name ?? 'Author',
    productionId: s?.production_id ?? null, productionName: s?.production_name ?? 'Production', notifyFromEmail: s?.notify_from_email ?? '',
  };
}
const ownerForRole = (s: Settings, role: 'author' | 'production' | null) => (role === 'author' ? s.authorId : role === 'production' ? s.productionId ?? s.authorId : null);
/** The author (and the Owner) give final approval. */
const canApprove = (m: Member, s: Settings) => m.role === 'Owner' || m.id === s.authorId;

async function studioMembers(db: Db) {
  const { results } = await db.prepare("SELECT id, name, email, role, divisions FROM members WHERE active = 1 AND removed_at IS NULL").all<Row>();
  return results.filter(r => r.role === 'Owner' || JSON.parse(String(r.divisions)).includes('publishing'));
}
async function marketingMembers(db: Db) {
  const { results } = await db.prepare("SELECT id, role, divisions FROM members WHERE active = 1 AND removed_at IS NULL").all<Row>();
  return results.filter(r => r.role === 'Owner' || JSON.parse(String(r.divisions)).includes('marketing')).map(r => String(r.id));
}
const checkPerson = (db: Db, id: string | null | undefined, what: string) => checkStaff(db, id ?? null, 'publishing', what);

/* ---------------- Activity and notices ---------------- */
async function log(db: Db, editionId: string, actorId: string | null, kind: string, detail: string) {
  const t = nowIso();
  await db.batch([
    db.prepare('INSERT INTO pub_activity (edition_id, at, actor_id, kind, detail) VALUES (?, ?, ?, ?, ?)').bind(editionId, t, actorId, kind, detail.slice(0, 1000)),
    db.prepare('UPDATE pub_editions SET last_activity_at = ? WHERE id = ?').bind(t, editionId),
  ]);
}

type Notice = { editionId: string | null; key: string; kind: string; title: string; detail?: string; link?: string };
/** In-app notices (and email, by each person's preference). One per person per key, so repeats are never sent twice. Never includes manuscript text. */
export async function notice(db: Db, to: (string | null | undefined)[], n: Notice, actorId: string | null = null) {
  const ids = [...new Set(to.filter((x): x is string => !!x && x !== actorId))];
  for (const id of ids) {
    await db.prepare('INSERT OR IGNORE INTO pub_notices (id, member_id, edition_id, key, kind, title, detail, link, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(newId(), id, n.editionId, n.key, n.kind, n.title.slice(0, 300), (n.detail ?? '').slice(0, 300), n.link ?? (n.editionId ? `studio-book/${n.editionId}` : 'studio-actions'), nowIso()).run();
  }
}

/* ---------------- Editions ---------------- */
const EDITION_FROM = `FROM pub_editions e JOIN pub_versions v ON v.id = e.version_id JOIN pub_books b ON b.id = v.book_id
  LEFT JOIN pub_series s ON s.id = b.series_id LEFT JOIN members o ON o.id = e.owner_id
  LEFT JOIN pub_files lf ON lf.edition_id = e.id AND lf.revision = e.manuscript_rev AND e.manuscript_rev > 0`;
const EDITION_COLS = `e.*, v.code AS version_code, v.country, v.region, b.id AS book_id, b.code AS book_code, b.title, b.sequence, b.legal,
  s.id AS series_id, s.code AS series_code, s.name AS series_name, s.accent, o.name AS owner_name,
  lf.id AS latest_file_id, lf.file_name AS latest_file_name, lf.link AS latest_file_link, lf.category AS latest_file_category,
  -- The edition's own cover, or else the latest cover on another edition of the same book.
  (SELECT cf.id FROM pub_files cf JOIN pub_editions ce ON ce.id = cf.edition_id JOIN pub_versions cv ON cv.id = ce.version_id
    WHERE cv.book_id = b.id AND cf.category = 'cover' AND cf.content_type LIKE 'image/%' ORDER BY cf.edition_id = e.id DESC, cf.uploaded_at DESC LIMIT 1) AS cover_file_id`;
const FEEDBACK_COLS = `,
  (SELECT COUNT(*) FROM pub_feedback t WHERE t.edition_id = e.id AND t.parent_id IS NULL AND t.kind = 'revision' AND t.resolved_at IS NULL) AS open_tasks,
  (SELECT substr(f.body, 1, 240) FROM pub_feedback f WHERE f.edition_id = e.id AND f.parent_id IS NULL AND f.resolved_at IS NULL AND f.author_id = ?1 ORDER BY f.created_at DESC LIMIT 1) AS author_feedback,
  (SELECT substr(f.body, 1, 240) FROM pub_feedback f WHERE f.edition_id = e.id AND f.parent_id IS NULL AND f.resolved_at IS NULL AND f.author_id = ?2 ORDER BY f.created_at DESC LIMIT 1) AS production_feedback`;

async function getEdition(db: Db, id: string, writable = true) {
  const e = await db.prepare(`SELECT ${EDITION_COLS} ${EDITION_FROM} WHERE e.id = ?`).bind(id).first<Row>();
  if (!e) fail(404, 'Edition not found.');
  if (writable && e!.archived_at) fail(400, 'This edition is archived. An administrator can restore it.');
  return e!;
}
const edName = (e: Row) => `${e.code} · ${e.title}`;

/**
 * Move an edition to a status and next-action owner, log it and tell the new owner.
 * ownerId undefined = the status's default owner; null = no one (allowed only where the status needs no owner).
 */
async function moveTo(c: Context<AppEnv>, e: Row, status: PubStatus, ownerId: string | null | undefined, note = '') {
  const db = c.env.DB, m = c.get('member'), s = await loadSettings(db);
  const owner = ownerId === undefined ? ownerForRole(s, roleOf(status)) ?? (PUB_UNASSIGNED_OK.includes(status) ? null : e.owner_id) : ownerId;
  if (!owner && !PUB_UNASSIGNED_OK.includes(status)) fail(400, `“${status}” needs a next-action owner. Choose one, or set the author and production editor in Publishing Studio › Settings.`);
  const t = nowIso(), changedOwner = (owner ?? null) !== (e.owner_id ?? null);
  await db.prepare('UPDATE pub_editions SET status = ?, owner_id = ?, assigned_at = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ?')
    .bind(status, owner, changedOwner ? (owner ? t : '') : e.assigned_at, m.id, t, e.id).run();
  if (status !== e.status) await log(db, e.id, m.id, 'Status', `${e.status} → ${status}${note ? ` (${note})` : ''}`);
  if (changedOwner) {
    const name = owner ? (await db.prepare('SELECT name FROM members WHERE id = ?').bind(owner).first<string>('name')) : null;
    await log(db, e.id, m.id, 'Assigned', name ? `Next action: ${name}` : 'No next-action owner');
  }
  if (owner && (changedOwner || status !== e.status))
    await notice(db, [owner], { editionId: e.id, key: `assign:${e.id}:${t}`, kind: 'New assignment', title: edName(e), detail: `${status}${e.due_date ? ` · due ${e.due_date}` : ''}` }, m.id);
  if (status === 'Published' && e.status !== 'Published')
    await notice(db, [s.authorId, ...(await marketingMembers(db))], { editionId: e.id, key: `published:${e.id}`, kind: 'Published', title: edName(e), detail: 'Now published', link: 'studio-library' }, m.id);
  return owner;
}

/** Revoke the current approval (a new file or new revision request supersedes it). */
async function revokeApproval(c: Context<AppEnv>, e: Row, reason: string) {
  if (!e.approved_file_id) return false;
  const db = c.env.DB, t = nowIso();
  await db.batch([
    db.prepare('UPDATE pub_approvals SET revoked_at = ?, revoked_reason = ? WHERE edition_id = ? AND revoked_at IS NULL').bind(t, reason, e.id),
    db.prepare('UPDATE pub_editions SET approved_file_id = NULL, approved_at = NULL, approved_by = NULL WHERE id = ?').bind(e.id),
    db.prepare("UPDATE pub_checklist SET state = 'open', done_by = NULL, done_at = NULL WHERE edition_id = ? AND item = 'Final author approval'").bind(e.id),
  ]);
  await log(db, e.id, c.get('member').id, 'Approval withdrawn', reason);
  e.approved_file_id = null;
  return true;
}

async function seedChecklist(db: Db, editionId: string) {
  await db.batch(PUB_CHECKLIST.map(([item, phase], i) => db.prepare('INSERT INTO pub_checklist (id, edition_id, sort, item, phase) VALUES (?, ?, ?, ?, ?)').bind(newId(), editionId, i + 1, item, phase)));
}

/* ---------------- Overview data ---------------- */
studio.get('/meta', async c => {
  const m = c.get('member'), db = c.env.DB, s = await loadSettings(db);
  const access = studioAccess(m)!;
  const prefs = await db.prepare('SELECT email_mode, reminder_days FROM pub_prefs WHERE member_id = ?').bind(m.id).first<Row>();
  const base = { access, canApprove: canApprove(m, s), prefs: { emailMode: prefs?.email_mode ?? 'off', reminderDays: prefs?.reminder_days ?? 2 } };
  if (access !== 'full') return c.json(base);
  const [series, books, people] = await Promise.all([
    db.prepare('SELECT id, code, name, accent, archived_at FROM pub_series ORDER BY sort, name').all<Row>(),
    db.prepare('SELECT b.id, b.code, b.title, b.series_id, b.legal, b.sequence FROM pub_books b WHERE b.archived_at IS NULL ORDER BY b.code').all<Row>(),
    studioMembers(db),
  ]);
  return c.json({
    ...base,
    settings: { authorId: s.authorId, authorName: s.authorName, productionId: s.productionId, productionName: s.productionId ? s.productionName : '', notifyFromEmail: isAdmin(m) ? s.notifyFromEmail : undefined },
    series: rowsToApi(series.results), books: rowsToApi(books.results), people: people.map(p => ({ id: p.id, name: p.name })),
  });
});

/** Every edition (one row each) for the dashboard, bookshelf and production tracker. Archived ones only on request. */
studio.get('/editions', async c => {
  requireStudio(c);
  const db = c.env.DB, s = await loadSettings(db);
  const archived = c.req.query('archived') === '1';
  const { results } = await db.prepare(`SELECT ${EDITION_COLS}${FEEDBACK_COLS} ${EDITION_FROM} WHERE ${archived ? 'e.archived_at IS NOT NULL' : 'e.archived_at IS NULL'}
    ORDER BY COALESCE(s.sort, 999), b.code, v.country, e.number`).bind(s.authorId ?? '', s.productionId ?? '').all<Row>();
  return c.json({ editions: rowsToApi(results), today: businessDate() });
});

studio.get('/export', async c => {
  requireStudio(c);
  const db = c.env.DB, s = await loadSettings(db);
  const { results } = await db.prepare(`SELECT ${EDITION_COLS}${FEEDBACK_COLS} ${EDITION_FROM} WHERE e.archived_at IS NULL ORDER BY COALESCE(s.sort, 999), b.code, v.country, e.number`)
    .bind(s.authorId ?? '', s.productionId ?? '').all<Row>();
  const head = ['Series', 'Book ID', 'Title', 'Jurisdiction', 'Edition', 'Edition ID', 'Manuscript version', 'Status', 'Priority', 'Action required by', 'Date assigned', 'Due date',
    'Target release', 'Release date', 'Open revision requests', `${s.authorName} latest feedback`, `${s.productionName} latest feedback`, 'Last activity', 'To confirm'];
  const lines = [head, ...results.map(e => [e.series_name ?? 'Standalone', e.book_code, e.title, [e.country, e.region].filter(Boolean).join(' / ') || 'General', e.number, e.code,
    versionLabel(e.manuscript_rev), e.status, e.priority, e.owner_name ?? '', (e.assigned_at || '').slice(0, 10), e.due_date, e.target_release, e.release_date, e.open_tasks,
    e.author_feedback ?? '', e.production_feedback ?? '', String(e.last_activity_at).slice(0, 10), e.confirm_note])];
  await audit(c, 'Exported the publishing production tracker', `${results.length} editions`);
  return new Response('﻿' + lines.map(l => l.map(csvCell).join(',')).join('\r\n'), {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="production-tracker-${businessDate()}.csv"` },
  });
});

/* ---------------- Book workspace ---------------- */
studio.get('/editions/:id', async c => {
  const m = requireStudio(c);
  const db = c.env.DB, s = await loadSettings(db);
  const e = await getEdition(db, c.req.param('id'), false);
  const [files, feedback, checklist, formats, approvals, activity, siblings, versions] = await db.batch<Row>([
    db.prepare(`SELECT f.id, f.category, f.revision, f.file_name, f.content_type, f.size, f.link, f.note, f.uploaded_at, u.name AS uploaded_by_name
      FROM pub_files f LEFT JOIN members u ON u.id = f.uploaded_by WHERE f.edition_id = ? ORDER BY f.uploaded_at DESC, f.rowid DESC`).bind(e.id),
    db.prepare(`SELECT f.id, f.edition_id, f.parent_id, f.kind, f.author_id, f.body, f.file_id, f.assignee_id, f.due_date, f.priority, f.mentions, f.resolved_at, f.resolved_by, f.resolution,
      f.created_at, f.edited_at, f.link, f.attach_name, f.attach_size, a.name AS author_name, x.name AS assignee_name, r.name AS resolved_by_name, pf.revision AS file_revision,
      (SELECT COUNT(*) FROM pub_feedback_history h WHERE h.feedback_id = f.id) AS edits
      FROM pub_feedback f LEFT JOIN members a ON a.id = f.author_id LEFT JOIN members x ON x.id = f.assignee_id LEFT JOIN members r ON r.id = f.resolved_by
      LEFT JOIN pub_files pf ON pf.id = f.file_id WHERE f.edition_id = ? ORDER BY f.created_at, f.rowid`).bind(e.id),
    db.prepare(`SELECT k.*, o.name AS owner_name, d.name AS done_by_name FROM pub_checklist k LEFT JOIN members o ON o.id = k.owner_id LEFT JOIN members d ON d.id = k.done_by
      WHERE k.edition_id = ? ORDER BY k.phase DESC, k.sort, k.rowid`).bind(e.id),
    db.prepare('SELECT * FROM pub_formats WHERE edition_id = ? ORDER BY created_at').bind(e.id),
    db.prepare(`SELECT p.*, u.name AS approved_by_name, f.revision, f.file_name FROM pub_approvals p LEFT JOIN members u ON u.id = p.approved_by LEFT JOIN pub_files f ON f.id = p.file_id
      WHERE p.edition_id = ? ORDER BY p.approved_at DESC`).bind(e.id),
    db.prepare('SELECT a.id, a.at, a.kind, a.detail, u.name AS actor_name FROM pub_activity a LEFT JOIN members u ON u.id = a.actor_id WHERE a.edition_id = ? ORDER BY a.id DESC LIMIT 300').bind(e.id),
    db.prepare('SELECT id, code, number, status, release_date, archived_at FROM pub_editions WHERE version_id = ? ORDER BY number').bind(e.version_id),
    db.prepare(`SELECT v.id, v.code, v.country, v.region, (SELECT x.id FROM pub_editions x WHERE x.version_id = v.id AND x.archived_at IS NULL ORDER BY x.number DESC LIMIT 1) AS latest_edition_id
      FROM pub_versions v WHERE v.book_id = ? AND v.archived_at IS NULL ORDER BY v.country, v.region`).bind(e.book_id),
  ]);
  await db.prepare('UPDATE pub_notices SET read_at = ? WHERE member_id = ? AND edition_id = ? AND read_at IS NULL').bind(nowIso(), m.id, e.id).run();
  return c.json({
    edition: toApi(e), files: rowsToApi(files.results), feedback: rowsToApi(feedback.results.map(f => ({ ...f, mentions: JSON.parse(String(f.mentions || '[]')) }))),
    checklist: rowsToApi(checklist.results), formats: rowsToApi(formats.results), approvals: rowsToApi(approvals.results), activity: rowsToApi(activity.results),
    editions: rowsToApi(siblings.results), versions: rowsToApi(versions.results),
    canApprove: canApprove(m, s), roles: { authorId: s.authorId, authorName: s.authorName, productionId: s.productionId, productionName: s.productionName },
  });
});

const editionInput = z.object({
  rev, priority: z.enum(PUB_PRIORITIES), ownerId: z.string().nullable().default(null), dueDate: optDate, targetRelease: optDate, releaseDate: optDate,
  confirmNote: text(500), description: text(4000), authorBio: text(2000), keywords: text(500), categories: text(500), notes: text(4000),
  legalReviewerId: z.string().nullable().default(null), lawCurrentAsOf: optDate, lastReview: optDate, nextReview: optDate, updateRequired: z.boolean().default(false),
});
const LOGGED: [keyof z.infer<typeof editionInput>, string, string][] = [
  ['priority', 'priority', 'Priority'], ['dueDate', 'due_date', 'Due date'], ['targetRelease', 'target_release', 'Target release'], ['releaseDate', 'release_date', 'Release date'],
  ['lawCurrentAsOf', 'law_current_as_of', 'Law current as of'], ['lastReview', 'last_review', 'Last legal review'], ['nextReview', 'next_review', 'Next legal review'],
  ['confirmNote', 'confirm_note', 'To confirm'],
];

studio.patch('/editions/:id', async c => {
  const m = requireStudio(c);
  const db = c.env.DB, v = await body(c, editionInput);
  const e = await getEdition(db, c.req.param('id'));
  await checkPerson(db, v.ownerId, 'next-action owner');
  await checkPerson(db, v.legalReviewerId, 'legal reviewer');
  if (!v.ownerId && !PUB_UNASSIGNED_OK.includes(e.status)) fail(400, `An edition at “${e.status}” needs a next-action owner.`);
  const t = nowIso(), ownerChanged = (v.ownerId ?? null) !== (e.owner_id ?? null);
  const r = await db.prepare(`UPDATE pub_editions SET priority = ?, owner_id = ?, assigned_at = ?, due_date = ?, target_release = ?, release_date = ?, confirm_note = ?, description = ?,
      author_bio = ?, keywords = ?, categories = ?, notes = ?, legal_reviewer_id = ?, law_current_as_of = ?, last_review = ?, next_review = ?, update_required = ?,
      updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
    .bind(v.priority, v.ownerId, ownerChanged ? (v.ownerId ? t : '') : e.assigned_at, v.dueDate, v.targetRelease, v.releaseDate, v.confirmNote, v.description, v.authorBio, v.keywords,
      v.categories, v.notes, v.legalReviewerId, v.lawCurrentAsOf, v.lastReview, v.nextReview, v.updateRequired ? 1 : 0, m.id, t, e.id, v.rev).run();
  if (!r.meta.changes) fail(409, 'This edition was changed by someone else since you opened it. Refresh and try again.');
  for (const [k, col, label] of LOGGED) if (String(v[k] ?? '') !== String(e[col] ?? '')) await log(db, e.id, m.id, 'Changed', `${label}: ${e[col] || '—'} → ${v[k] || '—'}`);
  if (!!v.updateRequired !== !!e.update_required) await log(db, e.id, m.id, 'Changed', v.updateRequired ? 'Marked: legal update required' : 'Cleared: legal update required');
  if (['description', 'author_bio', 'keywords', 'categories', 'notes'].some(col => String(v[col.replace(/_([a-z])/g, (_, x: string) => x.toUpperCase()) as keyof typeof v] ?? '') !== String(e[col] ?? '')))
    await log(db, e.id, m.id, 'Changed', 'Book details updated');
  if (ownerChanged) {
    const name = v.ownerId ? await db.prepare('SELECT name FROM members WHERE id = ?').bind(v.ownerId).first<string>('name') : null;
    await log(db, e.id, m.id, 'Assigned', name ? `Next action: ${name}` : 'No next-action owner');
    await notice(db, [v.ownerId], { editionId: e.id, key: `assign:${e.id}:${t}`, kind: 'New assignment', title: edName(e), detail: `${e.status}${v.dueDate ? ` · due ${v.dueDate}` : ''}` }, m.id);
  }
  if (v.targetRelease !== e.target_release || v.releaseDate !== e.release_date) {
    const s = await loadSettings(db);
    await notice(db, [s.authorId, ...(await marketingMembers(db))], { editionId: e.id, key: `release:${e.id}:${v.targetRelease}:${v.releaseDate}`, kind: 'Release date changed', title: edName(e),
      detail: v.releaseDate ? `Released ${v.releaseDate}` : v.targetRelease ? `Target release ${v.targetRelease}` : 'Release date cleared', link: 'studio-calendar' }, m.id);
  }
  return c.json({ ok: true });
});

/* ---------------- Workflow ---------------- */
studio.post('/editions/:id/status', async c => {
  const m = requireStudio(c);
  const db = c.env.DB;
  const v = await body(c, z.object({ rev, status: z.enum(PUB_STATUS_NAMES as [PubStatus, ...PubStatus[]]), ownerId: z.string().nullable().optional(), reason: text(500) }));
  const e = await getEdition(db, c.req.param('id'));
  if (e.rev !== v.rev) fail(409, 'This edition was changed by someone else since you opened it. Refresh and try again.');
  if (v.status === 'Approved for Publication') fail(400, 'Use Approve on the Files & Versions tab: approval is recorded against an exact file.');
  if (v.ownerId) await checkPerson(db, v.ownerId, 'next-action owner');
  const problems: string[] = [];
  if (v.status === 'Submitted to KDP') {
    if (!e.approved_file_id) problems.push('there is no current final approval');
    const open = await db.prepare("SELECT COUNT(*) AS n FROM pub_checklist WHERE edition_id = ? AND phase = 'pre' AND state = 'open'").bind(e.id).first<number>('n');
    if (open) problems.push(`${open} readiness checklist item${open === 1 ? ' is' : 's are'} still open`);
  }
  if (v.status === 'Published') {
    const { results: fm } = await db.prepare("SELECT format, status, url, isbn, asin FROM pub_formats WHERE edition_id = ? AND status NOT IN ('Not planned', 'Unpublished')").bind(e.id).all<Row>();
    if (!fm.length) problems.push('no publication format has been recorded on KDP Details');
    for (const f of fm) if (f.status !== 'Live' || !f.url || !(f.isbn || f.asin)) problems.push(`${f.format} isn’t verified (it needs status Live, the Amazon link and an ISBN or ASIN)`);
  }
  let note = '';
  if (problems.length) {
    if (!isAdmin(m) || !v.reason) fail(400, `Can’t move to “${v.status}”: ${problems.join('; ')}.${isAdmin(m) ? ' To go ahead anyway, give a reason for the exception.' : ' An administrator can make an exception with a reason.'}`);
    note = `exception: ${v.reason}`;
    await log(db, e.id, m.id, 'Exception', `${v.status} allowed although ${problems.join('; ')}. Reason: ${v.reason}`);
    await audit(c, 'Publishing Studio exception', `${e.code}: ${v.status} (${v.reason})`);
  } else if (v.reason) note = v.reason;
  await moveTo(c, e, v.status, v.ownerId === undefined ? undefined : v.ownerId, note);
  if (v.status === 'Published' && !e.release_date) {
    await db.prepare('UPDATE pub_editions SET release_date = ? WHERE id = ?').bind(businessDate(), e.id).run();
    await log(db, e.id, m.id, 'Changed', `Release date: — → ${businessDate()}`);
  }
  return c.json({ ok: true });
});

studio.post('/editions/:id/approve', async c => {
  const m = requireStudio(c);
  const db = c.env.DB, s = await loadSettings(db);
  if (!canApprove(m, s)) fail(403, `Final approval is given by ${s.authorName}.`);
  const v = await body(c, z.object({ fileId: z.string().min(1), note: text(1000) }));
  const e = await getEdition(db, c.req.param('id'));
  const f = await db.prepare('SELECT id, revision, file_name, uploaded_at FROM pub_files WHERE id = ? AND edition_id = ?').bind(v.fileId, e.id).first<Row>();
  if (!f || f.revision == null) fail(400, 'Choose a manuscript file of this edition to approve.');
  if (f!.revision !== e.manuscript_rev) fail(400, `Only the current version (${versionLabel(e.manuscript_rev)}) can be approved; ${versionLabel(f!.revision)} has been replaced.`);
  const open = await db.prepare("SELECT COUNT(*) AS n FROM pub_feedback WHERE edition_id = ? AND parent_id IS NULL AND kind = 'revision' AND resolved_at IS NULL").bind(e.id).first<number>('n');
  if (open) fail(400, `Resolve the ${open} open revision request${open === 1 ? '' : 's'} before approving.`);
  const t = nowIso();
  await db.batch([
    db.prepare('UPDATE pub_approvals SET revoked_at = ?, revoked_reason = ? WHERE edition_id = ? AND revoked_at IS NULL').bind(t, `Replaced by approval of ${versionLabel(f!.revision)}`, e.id),
    db.prepare('INSERT INTO pub_approvals (id, edition_id, file_id, approved_by, approved_at, note) VALUES (?, ?, ?, ?, ?, ?)').bind(newId(), e.id, f!.id, m.id, t, v.note),
    db.prepare('UPDATE pub_editions SET approved_file_id = ?, approved_at = ?, approved_by = ? WHERE id = ?').bind(f!.id, t, m.id, e.id),
    db.prepare("UPDATE pub_checklist SET state = 'done', done_by = ?, done_at = ? WHERE edition_id = ? AND item = 'Final author approval' AND state = 'open'").bind(m.id, t, e.id),
  ]);
  await log(db, e.id, m.id, 'Approved', `${versionLabel(f!.revision)} “${f!.file_name || 'link'}” (uploaded ${f!.uploaded_at}) approved for publication${v.note ? `: ${v.note}` : ''}`);
  await moveTo(c, { ...e, approved_file_id: f!.id }, 'Approved for Publication', undefined);
  return c.json({ ok: true, approvedAt: t });
});

/* ---------------- Files ---------------- */
const sendInput = z.enum(['', 'review', 'production']).default('');
/** After a new file: send it to the author for review, or (a manuscript) to production. */
async function afterFile(c: Context<AppEnv>, e: Row, f: { id: string; category: string; revision: number | null; name: string }, send: z.infer<typeof sendInput>) {
  const db = c.env.DB, m = c.get('member');
  const label = `${categoryName(f.category)}${f.revision ? ` ${versionLabel(f.revision)}` : ''}`;
  await log(db, e.id, m.id, 'File', `${label}: ${f.name}`);
  if (f.revision && e.approved_file_id) {
    await revokeApproval(c, e, `${versionLabel(f.revision)} uploaded after approval`);
    if (['Approved for Publication', 'Submitted to KDP', 'Final Approval Required'].includes(e.status) && !send) await moveTo(c, e, 'Awaiting Author Review', undefined, `new file ${versionLabel(f.revision)}`);
  }
  const fresh = await getEdition(db, e.id);
  if (send === 'review') await moveTo(c, fresh, 'Awaiting Author Review', undefined, `${label} sent for review`);
  else if (send === 'production') await moveTo(c, fresh, 'Manuscript Submitted', undefined, `${label} submitted`);
  else {
    const s = await loadSettings(db);
    await notice(db, [s.authorId, s.productionId, fresh.owner_id], { editionId: e.id, key: `file:${f.id}`, kind: 'New file', title: edName(e), detail: label }, m.id);
  }
}

async function insertFile(c: Context<AppEnv>, e: Row, category: string, f: { name: string; type: string; size: number; data: Uint8Array | null; link: string; note: string }) {
  const db = c.env.DB, m = c.get('member');
  const manuscript = PUB_MANUSCRIPT_CATEGORIES.includes(category);
  const id = newId();
  // The revision number is claimed in the same statement, so two uploads can't share one.
  if (manuscript) {
    await db.batch([
      db.prepare('UPDATE pub_editions SET manuscript_rev = manuscript_rev + 1, rev = rev + 1 WHERE id = ?').bind(e.id),
      db.prepare(`INSERT INTO pub_files (id, edition_id, category, revision, file_name, content_type, size, data, link, note, uploaded_by, uploaded_at)
        SELECT ?, id, ?, manuscript_rev, ?, ?, ?, ?, ?, ?, ?, ? FROM pub_editions WHERE id = ?`).bind(id, category, f.name, f.type, f.size, f.data, f.link, f.note, m.id, nowIso(), e.id),
    ]);
  } else {
    await db.prepare(`INSERT INTO pub_files (id, edition_id, category, revision, file_name, content_type, size, data, link, note, uploaded_by, uploaded_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, e.id, category, f.name, f.type, f.size, f.data, f.link, f.note, m.id, nowIso()).run();
  }
  const revision = manuscript ? await db.prepare('SELECT revision FROM pub_files WHERE id = ?').bind(id).first<number>('revision') : null;
  return { id, category, revision, name: f.name || f.link };
}

studio.post('/editions/:id/files', async c => {
  requireStudio(c);
  const category = z.enum(CATEGORY_IDS).parse(c.req.query('category') || 'working');
  const send = sendInput.parse(c.req.query('send') || '');
  const e = await getEdition(c.env.DB, c.req.param('id'));
  const up = await readUpload(c.req, MAX_STUDIO_FILE_BYTES, [EPUB]);
  let note = '';
  try { note = decodeURIComponent(c.req.header('x-file-note') || '').trim().slice(0, 1000); } catch { /* no note */ }
  const f = await insertFile(c, e, category, { name: up.name, type: up.type, size: up.bytes.length, data: up.bytes, link: '', note });
  await afterFile(c, e, f, send);
  return c.json({ id: f.id, revision: f.revision }, 201);
});

studio.post('/editions/:id/links', async c => {
  requireStudio(c);
  const v = await body(c, z.object({ category: z.enum(CATEGORY_IDS), link: httpsUrl.refine(Boolean, 'is required'), name: text(150), note: text(1000), send: sendInput }));
  const e = await getEdition(c.env.DB, c.req.param('id'));
  const f = await insertFile(c, e, v.category, { name: v.name, type: '', size: 0, data: null, link: v.link, note: v.note });
  await afterFile(c, e, f, v.send);
  return c.json({ id: f.id, revision: f.revision }, 201);
});

studio.get('/files/:id', async c => {
  const m = c.get('member'), db = c.env.DB;
  const f = await db.prepare(`SELECT f.file_name, f.content_type, f.data, f.category, e.status, e.archived_at FROM pub_files f JOIN pub_editions e ON e.id = f.edition_id WHERE f.id = ?`)
    .bind(c.req.param('id')).first<Row>();
  if (!f) fail(404, 'File not found.');
  // Marketing sees only promotional files and covers of approved or published editions.
  if (studioAccess(m) !== 'full' && !(['promo', 'cover'].includes(f!.category) && ['Approved for Publication', 'Submitted to KDP', 'Published'].includes(f!.status) && !f!.archived_at))
    fail(403, 'Unpublished files are private to JD Publishing.');
  if (!f!.data) fail(404, 'This entry is a link, not an uploaded file.');
  return fileResponse(f as { file_name: string; content_type: string; data: Uint8Array }, c.req.query('download') === '1');
});

/* ---------------- Editorial feedback ---------------- */
function mentionsIn(textBody: string, people: Row[]) {
  const lower = textBody.toLowerCase();
  return people.filter(p => {
    const full = String(p.name).toLowerCase(), first = full.split(/\s+/)[0];
    return lower.includes('@' + full) || new RegExp(`@${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(lower);
  }).map(p => String(p.id));
}

studio.post('/editions/:id/feedback', async c => {
  const m = requireStudio(c);
  const db = c.env.DB, s = await loadSettings(db);
  const v = await body(c, z.object({
    body: z.string().trim().min(1, 'is required').max(8000), kind: z.enum(['comment', 'revision']).default('comment'), parentId: z.string().nullable().default(null),
    fileId: z.string().nullable().default(null), assigneeId: z.string().nullable().default(null), dueDate: optDate, priority: z.enum(PUB_PRIORITIES).default('Normal'),
    link: httpsUrl,
  }));
  const e = await getEdition(db, c.req.param('id'));
  let parent: Row | null = null;
  if (v.parentId) {
    parent = await db.prepare('SELECT id, author_id, assignee_id, parent_id FROM pub_feedback WHERE id = ? AND edition_id = ?').bind(v.parentId, e.id).first<Row>();
    if (!parent || parent.parent_id) fail(400, 'Reply to a message in this edition’s thread.');
  }
  if (v.fileId && !(await db.prepare('SELECT 1 FROM pub_files WHERE id = ? AND edition_id = ?').bind(v.fileId, e.id).first())) fail(400, 'Link a file of this edition.');
  const kind = parent ? 'comment' : v.kind;
  let assignee = kind === 'revision' ? v.assigneeId ?? (m.id === s.authorId ? s.productionId : s.authorId) : null;
  if (kind === 'revision' && !assignee) fail(400, 'Choose who should make the revisions.');
  await checkPerson(db, assignee, 'assignee');
  const people = await studioMembers(db);
  const mentions = mentionsIn(v.body, people);
  const id = newId(), t = nowIso();
  await db.prepare(`INSERT INTO pub_feedback (id, edition_id, parent_id, kind, author_id, body, file_id, assignee_id, due_date, priority, mentions, link, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, e.id, parent?.id ?? null, kind, m.id, v.body, parent ? null : v.fileId, assignee, kind === 'revision' ? v.dueDate : '', v.priority, JSON.stringify(mentions), v.link, t).run();
  await log(db, e.id, m.id, kind === 'revision' ? 'Revision requested' : parent ? 'Reply' : 'Feedback', kind === 'revision' ? `Assigned to ${people.find(p => p.id === assignee)?.name ?? 'someone'}${v.dueDate ? `, due ${v.dueDate}` : ''}` : 'Message added');
  const title = edName(e);
  if (mentions.length) await notice(db, mentions, { editionId: e.id, key: `mention:${id}`, kind: 'Mentioned', title, detail: `${m.name} mentioned you` }, m.id);
  if (kind === 'revision') {
    await notice(db, [assignee], { editionId: e.id, key: `revision:${id}`, kind: 'Revision requested', title, detail: v.dueDate ? `Due ${v.dueDate}` : `From ${m.name}` }, m.id);
    if (e.approved_file_id) await revokeApproval(c, e, 'Revisions requested after approval');
    if (['Awaiting Author Review', 'Final Approval Required', 'Approved for Publication', 'Formatting in Progress', 'Manuscript Submitted'].includes(e.status)) await moveTo(c, await getEdition(db, e.id), 'Revisions Requested', assignee);
  } else {
    const to = parent ? [parent.author_id, parent.assignee_id] : [s.authorId, s.productionId, e.owner_id];
    await notice(db, to, { editionId: e.id, key: `feedback:${id}`, kind: parent ? 'New reply' : 'New feedback', title, detail: `From ${m.name}` }, m.id);
  }
  return c.json({ id }, 201);
});

async function loadFeedback(db: Db, id: string) {
  const f = await db.prepare('SELECT * FROM pub_feedback WHERE id = ?').bind(id).first<Row>();
  if (!f) fail(404, 'Message not found.');
  return f!;
}

/** Attach one document to your own message (a later upload replaces it). Word, PDF, images and the other studio file types. */
studio.post('/feedback/:id/attachment', async c => {
  const m = requireStudio(c);
  const db = c.env.DB;
  const f = await loadFeedback(db, c.req.param('id'));
  if (f.author_id !== m.id) fail(403, 'Only the person who wrote a message can attach a document to it.');
  const up = await readUpload(c.req, MAX_STUDIO_FILE_BYTES, [EPUB]);
  await db.prepare('UPDATE pub_feedback SET attach_name = ?, attach_type = ?, attach_size = ?, attach_data = ? WHERE id = ?').bind(up.name, up.type, up.bytes.length, up.bytes, f.id).run();
  await log(db, String(f.edition_id), m.id, 'Feedback document', `Attached ${up.name}`);
  return c.json({ ok: true }, 201);
});

studio.get('/feedback/:id/attachment', async c => {
  requireStudio(c);
  const f = await c.env.DB.prepare('SELECT attach_name AS file_name, attach_type AS content_type, attach_data AS data FROM pub_feedback WHERE id = ?').bind(c.req.param('id')).first<Row>();
  if (!f || !f.data) fail(404, 'No document is attached to this message.');
  return fileResponse(f as unknown as { file_name: string; content_type: string; data: Uint8Array }, c.req.query('download') === '1');
});

studio.patch('/feedback/:id', async c => {
  const m = requireStudio(c);
  const db = c.env.DB, v = await body(c, z.object({ body: z.string().trim().min(1, 'is required').max(8000) }));
  const f = await loadFeedback(db, c.req.param('id'));
  if (f.author_id !== m.id) fail(403, 'Only the person who wrote a message can edit it.');
  if (f.body === v.body) return c.json({ ok: true });
  const t = nowIso();
  await db.batch([
    db.prepare('INSERT INTO pub_feedback_history (id, feedback_id, body, replaced_at, replaced_by) VALUES (?, ?, ?, ?, ?)').bind(newId(), f.id, f.body, t, m.id),
    db.prepare('UPDATE pub_feedback SET body = ?, edited_at = ? WHERE id = ?').bind(v.body, t, f.id),
  ]);
  await log(db, f.edition_id, m.id, 'Feedback edited', 'A message was edited (the earlier wording is kept)');
  return c.json({ ok: true });
});

studio.get('/feedback/:id/history', async c => {
  requireStudio(c);
  const { results } = await c.env.DB.prepare('SELECT h.body, h.replaced_at, u.name AS replaced_by_name FROM pub_feedback_history h LEFT JOIN members u ON u.id = h.replaced_by WHERE h.feedback_id = ? ORDER BY h.replaced_at')
    .bind(c.req.param('id')).all();
  return c.json({ history: rowsToApi(results) });
});

studio.post('/feedback/:id/resolve', async c => {
  const m = requireStudio(c);
  const db = c.env.DB, v = await body(c, z.object({ resolution: text(2000) }));
  const f = await loadFeedback(db, c.req.param('id'));
  if (f.parent_id) fail(400, 'Resolve the original message, not a reply.');
  if (f.resolved_at) return c.json({ ok: true });
  const e = await getEdition(db, f.edition_id);
  await db.prepare('UPDATE pub_feedback SET resolved_at = ?, resolved_by = ?, resolution = ? WHERE id = ?').bind(nowIso(), m.id, v.resolution, f.id).run();
  await log(db, e.id, m.id, f.kind === 'revision' ? 'Revision resolved' : 'Feedback resolved', v.resolution || 'Resolved');
  const s = await loadSettings(db);
  if (f.kind === 'revision') {
    await notice(db, [f.author_id], { editionId: e.id, key: `resolved:${f.id}`, kind: 'Revision resolved', title: edName(e), detail: `By ${m.name}` }, m.id);
    const open = await db.prepare("SELECT COUNT(*) AS n FROM pub_feedback WHERE edition_id = ? AND parent_id IS NULL AND kind = 'revision' AND resolved_at IS NULL").bind(e.id).first<number>('n');
    if (!open && e.status === 'Revisions Requested') await moveTo(c, e, 'Awaiting Author Review', ownerForRole(s, 'author'), 'all revision requests resolved');
  }
  return c.json({ ok: true });
});

studio.post('/feedback/:id/reopen', async c => {
  const m = requireStudio(c);
  const db = c.env.DB;
  const f = await loadFeedback(db, c.req.param('id'));
  if (!f.resolved_at) return c.json({ ok: true });
  const e = await getEdition(db, f.edition_id);
  await db.prepare("UPDATE pub_feedback SET resolved_at = NULL, resolved_by = NULL WHERE id = ?").bind(f.id).run();
  await log(db, e.id, m.id, 'Feedback reopened', f.kind === 'revision' ? 'Revision request reopened' : 'Message reopened');
  if (f.kind === 'revision') {
    if (e.approved_file_id) await revokeApproval(c, e, 'A revision request was reopened');
    await notice(db, [f.assignee_id], { editionId: e.id, key: `reopen:${f.id}:${nowIso()}`, kind: 'Revision requested', title: edName(e), detail: 'Reopened' }, m.id);
  }
  return c.json({ ok: true });
});

/** Editorial Desk: the latest messages across every edition. */
studio.get('/desk', async c => {
  requireStudio(c);
  const open = c.req.query('open') === '1';
  const { results } = await c.env.DB.prepare(`SELECT f.id, f.edition_id, f.kind, f.body, f.due_date, f.priority, f.created_at, f.resolved_at, f.resolution, f.edited_at,
      a.name AS author_name, x.name AS assignee_name, pf.revision AS file_revision, e.code, b.title, s.accent,
      (SELECT COUNT(*) FROM pub_feedback r WHERE r.parent_id = f.id) AS replies
    FROM pub_feedback f JOIN pub_editions e ON e.id = f.edition_id JOIN pub_versions v ON v.id = e.version_id JOIN pub_books b ON b.id = v.book_id LEFT JOIN pub_series s ON s.id = b.series_id
    LEFT JOIN members a ON a.id = f.author_id LEFT JOIN members x ON x.id = f.assignee_id LEFT JOIN pub_files pf ON pf.id = f.file_id
    WHERE f.parent_id IS NULL AND e.archived_at IS NULL ${open ? 'AND f.resolved_at IS NULL' : ''} ORDER BY f.created_at DESC LIMIT 200`).all();
  return c.json({ feedback: rowsToApi(results) });
});

/* ---------------- Checklist and KDP details ---------------- */
studio.post('/editions/:id/checklist', async c => {
  const m = requireStudio(c);
  const db = c.env.DB, v = await body(c, z.object({ item: z.string().trim().min(1, 'is required').max(200), phase: z.enum(['pre', 'post']).default('pre'), format: text(40), ownerId: z.string().nullable().default(null) }));
  const e = await getEdition(db, c.req.param('id'));
  await checkPerson(db, v.ownerId, 'owner');
  const sort = (await db.prepare('SELECT MAX(sort) AS n FROM pub_checklist WHERE edition_id = ?').bind(e.id).first<number>('n')) ?? 0;
  await db.prepare('INSERT INTO pub_checklist (id, edition_id, sort, item, phase, format, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(newId(), e.id, sort + 1, v.item, v.phase, v.format, v.ownerId).run();
  await log(db, e.id, m.id, 'Checklist', `Added: ${v.item}${v.format ? ` (${v.format})` : ''}`);
  return c.json({ ok: true }, 201);
});

studio.patch('/checklist/:id', async c => {
  const m = requireStudio(c);
  const db = c.env.DB, v = await body(c, z.object({ state: z.enum(['open', 'done', 'na']), note: text(1000), ownerId: z.string().nullable().default(null) }));
  const k = await db.prepare('SELECT * FROM pub_checklist WHERE id = ?').bind(c.req.param('id')).first<Row>();
  if (!k) fail(404, 'Checklist item not found.');
  const e = await getEdition(db, k!.edition_id);
  if (v.state === 'na' && !v.note) fail(400, 'Give a reason when an item doesn’t apply.');
  if (k!.item === 'Final author approval' && v.state !== k!.state) fail(400, 'Final author approval is recorded by approving a file on Files & Versions.');
  await checkPerson(db, v.ownerId, 'owner');
  const t = nowIso();
  await db.prepare('UPDATE pub_checklist SET state = ?, note = ?, owner_id = ?, done_by = ?, done_at = ? WHERE id = ?')
    .bind(v.state, v.note, v.ownerId, v.state === 'open' ? null : k!.state === v.state ? k!.done_by : m.id, v.state === 'open' ? null : k!.state === v.state ? k!.done_at : t, k!.id).run();
  if (v.state !== k!.state) await log(db, e.id, m.id, 'Checklist', `${k!.item}: ${v.state === 'done' ? 'done' : v.state === 'na' ? `not applicable (${v.note})` : 'reopened'}`);
  if (v.ownerId && v.ownerId !== k!.owner_id) await notice(db, [v.ownerId], { editionId: e.id, key: `check:${k!.id}:${v.ownerId}`, kind: 'Checklist item', title: edName(e), detail: k!.item }, m.id);
  return c.json({ ok: true });
});

const formatInput = z.object({
  format: z.enum(PUB_FORMATS), isbn: z.string().trim().max(20).regex(/^[0-9Xx-]*$/, 'must be digits (and dashes)').default(''), asin: z.string().trim().max(12).regex(/^[A-Za-z0-9]*$/, 'must be letters and digits').default(''),
  marketplace: z.enum(PUB_MARKETPLACES).default('Amazon.com'), priceCents: z.number().int().nonnegative().max(100_000_00).nullable().default(null), currency: z.enum(['CAD', 'USD']).default('USD'),
  submittedOn: optDate, publishedOn: optDate, url: httpsUrl, status: z.enum(PUB_FORMAT_STATUSES).default('Planned'),
});
studio.post('/editions/:id/formats', async c => {
  const m = requireStudio(c);
  const db = c.env.DB, v = await body(c, formatInput);
  const e = await getEdition(db, c.req.param('id'));
  const t = nowIso();
  await db.prepare(`INSERT INTO pub_formats (id, edition_id, format, isbn, asin, marketplace, price_cents, currency, submitted_on, published_on, url, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(newId(), e.id, v.format, v.isbn, v.asin.toUpperCase(), v.marketplace, v.priceCents, v.currency, v.submittedOn, v.publishedOn, v.url, v.status, t, t).run();
  await log(db, e.id, m.id, 'KDP details', `Added ${v.format} (${v.marketplace}), ${v.status}`);
  return c.json({ ok: true }, 201);
});
studio.patch('/formats/:id', async c => {
  const m = requireStudio(c);
  const db = c.env.DB, v = await body(c, formatInput.extend({ rev }));
  const f = await db.prepare('SELECT * FROM pub_formats WHERE id = ?').bind(c.req.param('id')).first<Row>();
  if (!f) fail(404, 'Format not found.');
  const e = await getEdition(db, f!.edition_id);
  const r = await db.prepare(`UPDATE pub_formats SET format = ?, isbn = ?, asin = ?, marketplace = ?, price_cents = ?, currency = ?, submitted_on = ?, published_on = ?, url = ?, status = ?, updated_at = ?, rev = rev + 1
    WHERE id = ? AND rev = ?`).bind(v.format, v.isbn, v.asin.toUpperCase(), v.marketplace, v.priceCents, v.currency, v.submittedOn, v.publishedOn, v.url, v.status, nowIso(), f!.id, v.rev).run();
  if (!r.meta.changes) fail(409, 'This format was changed by someone else since you opened it. Refresh and try again.');
  const LABELS = { isbn: ['isbn', 'ISBN'], asin: ['asin', 'ASIN'], url: ['url', 'link'], published_on: ['publishedOn', 'publication date'], price_cents: ['priceCents', 'price'] } as const;
  const changes = Object.entries(LABELS).filter(([col, [k]]) => String(f![col] ?? '') !== String(v[k] ?? '')).map(([, [, label]]) => label);
  await log(db, e.id, m.id, 'KDP details', `${v.format} (${v.marketplace}) updated${changes.length ? `: ${changes.join(', ')}` : ''}${v.status !== f!.status ? ` → ${v.status}` : ''}`);
  return c.json({ ok: true });
});

/* ---------------- Creating series, books, versions and editions ---------------- */
const code = (max: number) => z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]*$/, 'use letters, digits and dashes').max(max);
const accent = z.union([z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a colour like #5b2a86'), z.literal('')]).default('');
const uniqueErr = (e: unknown, what: string) => { if (/UNIQUE constraint failed/.test(String(e))) fail(409, `That ${what} ID is already in use.`); throw e; };

studio.post('/series', async c => {
  requireStudio(c);
  const v = await body(c, z.object({ code: code(10), name: z.string().trim().min(1, 'is required').max(200), accent }));
  const sort = (await c.env.DB.prepare('SELECT MAX(sort) AS n FROM pub_series').first<number>('n')) ?? 0;
  const id = newId();
  await c.env.DB.prepare('INSERT INTO pub_series (id, code, name, accent, sort, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id, v.code, v.name, v.accent, sort + 1, nowIso()).run().catch(e => uniqueErr(e, 'series'));
  await audit(c, 'Created publishing series', `${v.code} ${v.name}`);
  return c.json({ id }, 201);
});
studio.patch('/series/:id', async c => {
  requireStudio(c);
  const v = await body(c, z.object({ name: z.string().trim().min(1, 'is required').max(200), accent }));
  const r = await c.env.DB.prepare('UPDATE pub_series SET name = ?, accent = ? WHERE id = ?').bind(v.name, v.accent, c.req.param('id')).run();
  if (!r.meta.changes) fail(404, 'Series not found.');
  await audit(c, 'Updated publishing series', v.name);
  return c.json({ ok: true });
});

const versionCode = (bookCode: string, country: string, region: string) => [bookCode, country, region].filter(Boolean).join('-').toUpperCase();
const jurisdiction = { country: z.enum(['', 'CA', 'US']).default(''), region: z.string().trim().toUpperCase().regex(/^[A-Z]{0,3}$/, 'use a 2-letter province or state code').default('') };

/** A first or later edition in a version. Copies reusable details only; the workflow, approval and checklist start fresh. */
async function createEdition(c: Context<AppEnv>, version: Row, status: PubStatus, from: Row | null, number = 1) {
  const db = c.env.DB, m = c.get('member'), s = await loadSettings(db);
  const owner = ownerForRole(s, roleOf(status));
  if (!owner && !PUB_UNASSIGNED_OK.includes(status)) fail(400, `“${status}” needs a next-action owner. Set the author and production editor in Publishing Studio › Settings.`);
  const id = newId(), t = nowIso(), editionCode = `${version.code}-E${pad(number)}`;
  await db.prepare(`INSERT INTO pub_editions (id, version_id, number, code, previous_edition_id, status, priority, owner_id, assigned_at, description, author_bio, keywords, categories,
      legal_reviewer_id, last_activity_at, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, version.id, number, editionCode, number > 1 ? from?.id ?? null : null, status, from?.priority ?? 'Normal', owner, owner ? t : '', from?.description ?? '', from?.author_bio ?? '',
      from?.keywords ?? '', from?.categories ?? '', from?.legal_reviewer_id ?? null, t, m.id, t, m.id, t).run().catch(e => uniqueErr(e, 'edition'));
  await seedChecklist(db, id);
  await log(db, id, m.id, 'Added', `${editionCode} created at “${status}”${from ? `; details copied from ${from.code}` : ''}`);
  if (owner) await notice(db, [owner], { editionId: id, key: `assign:${id}:${t}`, kind: 'New assignment', title: editionCode, detail: status }, m.id);
  return { id, code: editionCode };
}

const createStatus = z.enum(PUB_STATUS_NAMES.filter(s => !['Approved for Publication', 'Submitted to KDP', 'Published'].includes(s)) as [PubStatus, ...PubStatus[]]).default('Concept / Planned');

studio.post('/books', async c => {
  requireStudio(c);
  const db = c.env.DB;
  const v = await body(c, z.object({ seriesId: z.string().nullable().default(null), code: code(20), title: z.string().trim().min(1, 'is required').max(300),
    sequence: z.number().int().positive().max(999).nullable().default(null), legal: z.boolean().default(false), ...jurisdiction, status: createStatus }));
  if (v.seriesId && !(await db.prepare('SELECT 1 FROM pub_series WHERE id = ? AND archived_at IS NULL').bind(v.seriesId).first())) fail(400, 'Choose a series, or none for a standalone book.');
  const bookId = newId(), versionId = newId(), t = nowIso(), vc = versionCode(v.code, v.country, v.region);
  await db.batch([
    db.prepare('INSERT INTO pub_books (id, series_id, code, title, sequence, legal, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(bookId, v.seriesId, v.code, v.title, v.sequence, v.legal ? 1 : 0, t),
    db.prepare('INSERT INTO pub_versions (id, book_id, code, country, region, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(versionId, bookId, vc, v.country, v.region, t),
  ]).catch(e => uniqueErr(e, 'book'));
  const ed = await createEdition(c, { id: versionId, code: vc }, v.status, null);
  await audit(c, 'Created book', `${v.code} ${v.title}`);
  return c.json({ id: bookId, editionId: ed.id }, 201);
});

studio.patch('/books/:id', async c => {
  const m = requireStudio(c);
  const db = c.env.DB;
  const v = await body(c, z.object({ title: z.string().trim().min(1, 'is required').max(300), sequence: z.number().int().positive().max(999).nullable().default(null), legal: z.boolean().default(false), seriesId: z.string().nullable().default(null) }));
  const b = await db.prepare('SELECT * FROM pub_books WHERE id = ?').bind(c.req.param('id')).first<Row>();
  if (!b) fail(404, 'Book not found.');
  if (v.seriesId && !(await db.prepare('SELECT 1 FROM pub_series WHERE id = ?').bind(v.seriesId).first())) fail(400, 'Choose a series.');
  await db.prepare('UPDATE pub_books SET title = ?, sequence = ?, legal = ?, series_id = ? WHERE id = ?').bind(v.title, v.sequence, v.legal ? 1 : 0, v.seriesId, b!.id).run();
  if (v.title !== b!.title) {
    const { results } = await db.prepare('SELECT e.id FROM pub_editions e JOIN pub_versions v ON v.id = e.version_id WHERE v.book_id = ?').bind(b!.id).all<Row>();
    for (const e of results) await log(db, e.id, m.id, 'Changed', `Book title: ${b!.title} → ${v.title}`);
  }
  return c.json({ ok: true });
});

studio.post('/books/:id/versions', async c => {
  requireStudio(c);
  const db = c.env.DB, v = await body(c, z.object({ ...jurisdiction, status: createStatus }));
  if (!v.country) fail(400, 'Choose the country for the new version.');
  const b = await db.prepare('SELECT * FROM pub_books WHERE id = ? AND archived_at IS NULL').bind(c.req.param('id')).first<Row>();
  if (!b) fail(404, 'Book not found.');
  const vc = versionCode(b!.code, v.country, v.region), versionId = newId();
  await db.prepare('INSERT INTO pub_versions (id, book_id, code, country, region, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(versionId, b!.id, vc, v.country, v.region, nowIso()).run().catch(e => uniqueErr(e, 'version'));
  // Reusable details come from the book's most recent edition; that edition and its version are left exactly as they are.
  const from = await db.prepare('SELECT e.* FROM pub_editions e JOIN pub_versions v ON v.id = e.version_id WHERE v.book_id = ? ORDER BY e.created_at DESC LIMIT 1').bind(b!.id).first<Row>();
  const ed = await createEdition(c, { id: versionId, code: vc }, v.status, from ? { ...from, id: null } : null);
  await audit(c, 'Created jurisdictional version', vc);
  return c.json({ id: versionId, editionId: ed.id }, 201);
});

studio.post('/versions/:id/editions', async c => {
  requireStudio(c);
  const db = c.env.DB, v = await body(c, z.object({ status: createStatus }));
  const version = await db.prepare('SELECT * FROM pub_versions WHERE id = ? AND archived_at IS NULL').bind(c.req.param('id')).first<Row>();
  if (!version) fail(404, 'Version not found.');
  const prev = await db.prepare('SELECT * FROM pub_editions WHERE version_id = ? ORDER BY number DESC LIMIT 1').bind(version!.id).first<Row>();
  const ed = await createEdition(c, version!, v.status, prev, (prev?.number ?? 0) + 1);
  if (prev) await log(db, prev.id, c.get('member').id, 'New edition', `${ed.code} created; this edition and its files are kept`);
  await audit(c, 'Created new edition', ed.code);
  return c.json({ id: ed.id }, 201);
});

studio.post('/editions/:id/archive', async c => {
  const m = requireStudio(c);
  if (!isAdmin(m)) fail(403, 'Only an administrator can archive an edition.');
  const v = await body(c, z.object({ reason: z.string().trim().min(1, 'is required').max(500) }));
  const e = await getEdition(c.env.DB, c.req.param('id'));
  await c.env.DB.prepare('UPDATE pub_editions SET archived_at = ?, rev = rev + 1 WHERE id = ?').bind(nowIso(), e.id).run();
  await log(c.env.DB, e.id, m.id, 'Archived', v.reason);
  await audit(c, 'Archived edition', `${e.code}: ${v.reason}`);
  return c.json({ ok: true });
});
studio.post('/editions/:id/restore', async c => {
  const m = requireStudio(c);
  if (!isAdmin(m)) fail(403, 'Only an administrator can restore an edition.');
  const e = await getEdition(c.env.DB, c.req.param('id'), false);
  await c.env.DB.prepare('UPDATE pub_editions SET archived_at = NULL, rev = rev + 1 WHERE id = ?').bind(e.id).run();
  await log(c.env.DB, e.id, m.id, 'Restored', 'Restored from the archive');
  await audit(c, 'Restored edition', e.code);
  return c.json({ ok: true });
});

/* ---------------- My action items, library, calendar ---------------- */
studio.get('/actions', async c => {
  const m = requireStudio(c);
  const db = c.env.DB;
  const [eds, tasks, checks, notices] = await db.batch<Row>([
    db.prepare(`SELECT e.id, e.code, e.status, e.priority, e.due_date, e.assigned_at, b.title, s.accent, lf.id AS latest_file_id, lf.revision AS latest_revision
      FROM pub_editions e JOIN pub_versions v ON v.id = e.version_id JOIN pub_books b ON b.id = v.book_id LEFT JOIN pub_series s ON s.id = b.series_id
      LEFT JOIN pub_files lf ON lf.edition_id = e.id AND lf.revision = e.manuscript_rev AND e.manuscript_rev > 0
      WHERE e.owner_id = ? AND e.archived_at IS NULL AND e.status NOT IN ('Published', 'Discontinued', 'Superseded')`).bind(m.id),
    db.prepare(`SELECT f.id, f.edition_id, f.body, f.due_date, f.priority, f.created_at, a.name AS author_name, e.code, b.title, s.accent, pf.revision AS file_revision
      FROM pub_feedback f JOIN pub_editions e ON e.id = f.edition_id JOIN pub_versions v ON v.id = e.version_id JOIN pub_books b ON b.id = v.book_id LEFT JOIN pub_series s ON s.id = b.series_id
      LEFT JOIN members a ON a.id = f.author_id LEFT JOIN pub_files pf ON pf.id = f.file_id
      WHERE f.assignee_id = ? AND f.kind = 'revision' AND f.parent_id IS NULL AND f.resolved_at IS NULL AND e.archived_at IS NULL`).bind(m.id),
    db.prepare(`SELECT k.id, k.edition_id, k.item, k.format, e.code, b.title, e.due_date FROM pub_checklist k JOIN pub_editions e ON e.id = k.edition_id JOIN pub_versions v ON v.id = e.version_id
      JOIN pub_books b ON b.id = v.book_id WHERE k.owner_id = ? AND k.state = 'open' AND e.archived_at IS NULL`).bind(m.id),
    db.prepare('SELECT id, edition_id, kind, title, detail, link, created_at, read_at FROM pub_notices WHERE member_id = ? ORDER BY created_at DESC LIMIT 100').bind(m.id),
  ]);
  return c.json({ editions: rowsToApi(eds.results), tasks: rowsToApi(tasks.results), checklist: rowsToApi(checks.results), notices: rowsToApi(notices.results), today: businessDate() });
});

/** Published editions (and any edition with a live format), with formats and the other editions of the same version. Marketing can see this. */
studio.get('/library', async c => {
  const db = c.env.DB;
  const { results } = await db.prepare(`SELECT e.id, e.code, e.number, e.status, e.release_date, e.target_release, e.description, v.id AS version_id, v.country, v.region, b.code AS book_code, b.title,
      s.name AS series_name, s.accent, (SELECT cf.id FROM pub_files cf WHERE cf.edition_id = e.id AND cf.category = 'cover' AND cf.content_type LIKE 'image/%' ORDER BY cf.uploaded_at DESC LIMIT 1) AS cover_file_id
    FROM pub_editions e JOIN pub_versions v ON v.id = e.version_id JOIN pub_books b ON b.id = v.book_id LEFT JOIN pub_series s ON s.id = b.series_id
    WHERE e.archived_at IS NULL AND (e.status = 'Published' OR EXISTS (SELECT 1 FROM pub_formats f WHERE f.edition_id = e.id AND f.status = 'Live'))
    ORDER BY COALESCE(s.sort, 999), b.code, v.country, e.number`).all<Row>();
  const ids = results.map(r => r.id), versionIds = [...new Set(results.map(r => r.version_id))];
  const q = (n: number) => Array(n).fill('?').join(',');
  const formats = ids.length ? (await db.prepare(`SELECT * FROM pub_formats WHERE edition_id IN (${q(ids.length)}) AND status IN ('Live', 'Submitted', 'Unpublished') ORDER BY format`).bind(...ids).all<Row>()).results : [];
  const promo = ids.length ? (await db.prepare(`SELECT id, edition_id, file_name, link, note FROM pub_files WHERE edition_id IN (${q(ids.length)}) AND category = 'promo' ORDER BY uploaded_at DESC`).bind(...ids).all<Row>()).results : [];
  const others = versionIds.length ? (await db.prepare(`SELECT id, version_id, code, number, status, release_date FROM pub_editions WHERE archived_at IS NULL AND version_id IN (${q(versionIds.length)}) ORDER BY number`).bind(...versionIds).all<Row>()).results : [];
  return c.json({
    editions: results.map(r => ({
      ...toApi<Row>(r), formats: rowsToApi(formats.filter(f => f.edition_id === r.id)), promo: rowsToApi(promo.filter(f => f.edition_id === r.id)),
      otherEditions: rowsToApi(others.filter(o => o.version_id === r.version_id && o.id !== r.id).map(o => ({ ...o, status: studioAccess(c.get('member')) === 'full' || o.status === 'Published' ? o.status : 'In production' }))),
    })),
  });
});

/** Target and actual release dates, kept separate. Marketing sees approved, submitted and published editions only. */
studio.get('/calendar', async c => {
  const full = studioAccess(c.get('member')) === 'full';
  const { results } = await c.env.DB.prepare(`SELECT e.id, e.code, e.status, e.target_release, e.release_date, e.rev, b.title, s.name AS series_name, s.accent
    FROM pub_editions e JOIN pub_versions v ON v.id = e.version_id JOIN pub_books b ON b.id = v.book_id LEFT JOIN pub_series s ON s.id = b.series_id
    WHERE e.archived_at IS NULL AND (e.target_release <> '' OR e.release_date <> '') ${full ? '' : "AND e.status IN ('Approved for Publication', 'Submitted to KDP', 'Published')"}`).all<Row>();
  const entries = results.flatMap(r => [
    ...(r.target_release ? [{ ...toApi<Row>(r), kind: 'Target', date: r.target_release }] : []),
    ...(r.release_date ? [{ ...toApi<Row>(r), kind: 'Released', date: r.release_date }] : []),
  ]).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  let history: Row[] = [];
  if (full) history = (await c.env.DB.prepare(`SELECT a.at, a.detail, u.name AS actor_name, e.code FROM pub_activity a JOIN pub_editions e ON e.id = a.edition_id LEFT JOIN members u ON u.id = a.actor_id
    WHERE a.kind = 'Changed' AND (a.detail LIKE 'Target release:%' OR a.detail LIKE 'Release date:%') ORDER BY a.id DESC LIMIT 50`).all<Row>()).results;
  return c.json({ entries, history: rowsToApi(history) });
});

/** Change a target or actual release date from the calendar (logged on the edition). */
studio.post('/editions/:id/dates', async c => {
  const m = requireStudio(c);
  const db = c.env.DB, v = await body(c, z.object({ rev, targetRelease: optDate, releaseDate: optDate }));
  const e = await getEdition(db, c.req.param('id'));
  const r = await db.prepare('UPDATE pub_editions SET target_release = ?, release_date = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?')
    .bind(v.targetRelease, v.releaseDate, m.id, nowIso(), e.id, v.rev).run();
  if (!r.meta.changes) fail(409, 'This edition was changed by someone else since you opened it. Refresh and try again.');
  if (v.targetRelease !== e.target_release) await log(db, e.id, m.id, 'Changed', `Target release: ${e.target_release || '—'} → ${v.targetRelease || '—'}`);
  if (v.releaseDate !== e.release_date) await log(db, e.id, m.id, 'Changed', `Release date: ${e.release_date || '—'} → ${v.releaseDate || '—'}`);
  const s = await loadSettings(db);
  await notice(db, [s.authorId, ...(await marketingMembers(db))], { editionId: e.id, key: `release:${e.id}:${v.targetRelease}:${v.releaseDate}`, kind: 'Release date changed', title: edName(e),
    detail: v.releaseDate ? `Released ${v.releaseDate}` : v.targetRelease ? `Target release ${v.targetRelease}` : 'Release date cleared', link: 'studio-calendar' }, m.id);
  return c.json({ ok: true });
});

/* ---------------- Notices, preferences and settings ---------------- */
studio.get('/notices/unread', async c => {
  const n = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM pub_notices WHERE member_id = ? AND read_at IS NULL').bind(c.get('member').id).first<number>('n');
  return c.json({ unread: n ?? 0 });
});
studio.get('/notices', async c => {
  const { results } = await c.env.DB.prepare('SELECT id, edition_id, kind, title, detail, link, created_at, read_at FROM pub_notices WHERE member_id = ? ORDER BY created_at DESC LIMIT 100').bind(c.get('member').id).all();
  return c.json({ notices: rowsToApi(results) });
});
studio.post('/notices/read', async c => {
  const v = await body(c, z.object({ ids: z.array(z.string()).max(200).optional(), unread: z.boolean().default(false) }));
  const m = c.get('member'), db = c.env.DB;
  const value = v.unread ? null : nowIso();
  if (v.ids) for (const id of v.ids) await db.prepare('UPDATE pub_notices SET read_at = ? WHERE id = ? AND member_id = ?').bind(value, id, m.id).run();
  else await db.prepare('UPDATE pub_notices SET read_at = ? WHERE member_id = ? AND read_at IS NULL').bind(value, m.id).run();
  return c.json({ ok: true });
});

studio.put('/prefs', async c => {
  const m = c.get('member');
  const v = await body(c, z.object({ emailMode: z.enum(['off', 'instant', 'digest']), reminderDays: z.number().int().min(0).max(30) }));
  await c.env.DB.prepare(`INSERT INTO pub_prefs (member_id, email_mode, reminder_days) VALUES (?, ?, ?) ON CONFLICT (member_id) DO UPDATE SET email_mode = excluded.email_mode, reminder_days = excluded.reminder_days`)
    .bind(m.id, v.emailMode, v.reminderDays).run();
  return c.json({ ok: true });
});

studio.put('/settings', async c => {
  const m = requireStudio(c);
  if (!isAdmin(m)) fail(403, 'Only an administrator can change the Studio’s roles.');
  const v = await body(c, z.object({ authorId: z.string().nullable().default(null), productionId: z.string().nullable().default(null), notifyFromEmail: z.union([z.string().trim().email('must be an email address'), z.literal('')]).default('') }));
  await checkPerson(c.env.DB, v.authorId, 'author');
  await checkPerson(c.env.DB, v.productionId, 'production editor');
  await c.env.DB.prepare('UPDATE pub_settings SET author_id = ?, production_id = ?, notify_from_email = ?, updated_at = ? WHERE id = 1').bind(v.authorId, v.productionId, v.notifyFromEmail, nowIso()).run();
  await audit(c, 'Changed Publishing Studio roles', 'Author, production editor and notice address');
  return c.json({ ok: true });
});


/* ---------------- Reminders and email (every minute, from the server's scheduler) ---------------- */
const esc = (s: string) => s.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
const nyHour = (now: Date) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(now));
const plusDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

function studioEmail(env: Env, items: Row[], intro: string) {
  const base = (env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  const link = (l: string) => `${base}/#/${l || 'studio-actions'}`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:640px">
<div style="border-top:4px solid #3b1f5c;padding:16px 0 4px"><strong style="color:#3b1f5c">Momentum Publishing Studio</strong></div>
<p>${esc(intro)}</p>
<table style="border-collapse:collapse;font-size:14px">${items.map(n => `<tr><td style="padding:6px 14px 6px 0;color:#666;vertical-align:top">${esc(n.kind)}</td><td style="padding:6px 0"><a href="${esc(link(n.link))}" style="color:#3b1f5c">${esc(n.title)}</a>${n.detail ? `<div style="color:#666;font-size:13px">${esc(n.detail)}</div>` : ''}</td></tr>`).join('')}</table>
<p style="color:#777;font-size:12px;margin-top:18px">You’ll need to sign in to Momentum. Manuscripts and feedback are never included in these emails. Change how you get these in Publishing Studio › My Action Items.</p></div>`;
  const textBody = [intro, '', ...items.map(n => `${n.kind}: ${n.title}${n.detail ? ` (${n.detail})` : ''}\n${link(n.link)}`), '', 'Sign-in required. Manuscripts and feedback are never included in these emails.'].join('\n');
  return { html, text: textBody };
}

/** Deadline and legal-review reminders, then emails for people who asked for them (instantly, or a daily digest after 8 a.m. New York time). */
export async function runStudioScheduler(env: Env, now = new Date()) {
  const db = env.DB, today = businessDate(), s = await loadSettings(db);
  const { results: prefs } = await db.prepare('SELECT member_id, email_mode, reminder_days, last_digest FROM pub_prefs').all<Row>();
  const daysFor = (id: string) => Number(prefs.find(p => p.member_id === id)?.reminder_days ?? 2);
  let reminders = 0;
  const remind = async (to: string | null, editionId: string, key: string, kind: string, title: string, detail: string) => {
    if (!to || await db.prepare('SELECT 1 FROM pub_notices WHERE member_id = ? AND key = ?').bind(to, key).first()) return;
    await notice(db, [to], { editionId, key, kind, title, detail });
    reminders++;
  };
  const { results: eds } = await db.prepare(`SELECT e.id, e.code, e.owner_id, e.due_date, b.title FROM pub_editions e JOIN pub_versions v ON v.id = e.version_id JOIN pub_books b ON b.id = v.book_id
    WHERE e.archived_at IS NULL AND e.owner_id IS NOT NULL AND e.due_date <> '' AND e.status NOT IN ('Published', 'Discontinued', 'Superseded', 'On Hold')`).all<Row>();
  for (const e of eds) if (e.due_date <= plusDays(today, daysFor(e.owner_id)))
    await remind(e.owner_id, e.id, `${e.due_date < today ? 'overdue' : 'due'}:${e.id}:${e.due_date}`, e.due_date < today ? 'Overdue' : 'Deadline approaching', `${e.code} · ${e.title}`, `Due ${e.due_date}`);
  const { results: legal } = await db.prepare(`SELECT e.id, e.code, e.next_review, e.legal_reviewer_id, b.title FROM pub_editions e JOIN pub_versions v ON v.id = e.version_id JOIN pub_books b ON b.id = v.book_id
    WHERE e.archived_at IS NULL AND e.next_review <> '' AND e.status NOT IN ('Discontinued', 'Superseded')`).all<Row>();
  for (const e of legal) {
    const who = e.legal_reviewer_id ?? s.authorId;
    if (who && e.next_review <= plusDays(today, Math.max(daysFor(who), 14))) await remind(who, e.id, `legal:${e.id}:${e.next_review}`, 'Legal review due', `${e.code} · ${e.title}`, `Next review ${e.next_review}`);
  }
  const { results: tasks } = await db.prepare(`SELECT f.id, f.edition_id, f.assignee_id, f.due_date, e.code, b.title FROM pub_feedback f JOIN pub_editions e ON e.id = f.edition_id JOIN pub_versions v ON v.id = e.version_id
    JOIN pub_books b ON b.id = v.book_id WHERE f.kind = 'revision' AND f.parent_id IS NULL AND f.resolved_at IS NULL AND f.due_date <> '' AND f.assignee_id IS NOT NULL AND e.archived_at IS NULL`).all<Row>();
  for (const t of tasks) if (t.due_date <= plusDays(today, daysFor(t.assignee_id)))
    await remind(t.assignee_id, t.edition_id, `task-${t.due_date < today ? 'overdue' : 'due'}:${t.id}:${t.due_date}`, t.due_date < today ? 'Revision overdue' : 'Revision due', `${t.code} · ${t.title}`, `Due ${t.due_date}`);

  // Email. Only notices from the last day are sent, so turning email on never sends a backlog.
  let emailed = 0;
  const fromEmail = s.notifyFromEmail || (env.EMAIL_PROVIDER === 'log' ? 'studio@example.test' : '');
  if (!fromEmail || !providerReady(env)) return { reminders, emailed };
  const since = new Date(now.getTime() - 86400000).toISOString();
  for (const p of prefs.filter(x => x.email_mode !== 'off')) {
    const to = await db.prepare('SELECT email FROM members WHERE id = ? AND active = 1 AND removed_at IS NULL').bind(p.member_id).first<string>('email');
    if (!to) continue;
    const digest = p.email_mode === 'digest';
    if (digest && (p.last_digest >= today || nyHour(now) < 8)) continue;
    const { results: items } = await db.prepare('SELECT id, kind, title, detail, link FROM pub_notices WHERE member_id = ? AND emailed_at IS NULL AND read_at IS NULL AND created_at >= ? ORDER BY created_at')
      .bind(p.member_id, since).all<Row>();
    if (digest) await db.prepare('UPDATE pub_prefs SET last_digest = ? WHERE member_id = ?').bind(today, p.member_id).run();
    if (!items.length) continue;
    for (const batch of digest ? [items] : items.map(i => [i])) {
      const mail = studioEmail(env, batch, digest ? `Your Publishing Studio summary for ${today}.` : 'There’s something new for you in the Publishing Studio.');
      const subject = digest ? `Publishing Studio: ${batch.length} update${batch.length === 1 ? '' : 's'}` : `Publishing Studio: ${batch[0].kind} – ${batch[0].title}`;
      // Marked first, so a slow or failed send is never repeated every minute.
      for (const i of batch) await db.prepare('UPDATE pub_notices SET emailed_at = ? WHERE id = ?').bind(nowIso(), i.id).run();
      try {
        const r = await sendNotice(env, { fromName: 'Momentum Publishing Studio', fromEmail, to, subject: subject.slice(0, 200), ...mail });
        if (r.ok) emailed++; else console.error('Publishing Studio email failed', r.error);
      } catch (e) { console.error('Publishing Studio email failed', (e as Error).message); }
    }
  }
  return { reminders, emailed };
}
