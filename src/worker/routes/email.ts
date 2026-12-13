import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { CONSENT_BASIS_IDS, FIELD_KEY, IMPORT_CHUNK, REVIEW_BASES, basisInfo, impliedUntil, isEmailAddress, type ConsentBasis } from '../../shared/email';
import { nyDate } from '../../shared/time';
import { addressDeps, checkAddresses } from '../email/addresses';
import { canUseBrand, consentStatements, evidenceProblem, loadBrands, logStatement, requireBrand, unsubscribe, type BrandRow, type Evidence } from '../email/consent';
import { checkIdentity, providerReady } from '../email/mail';
import { effectiveLimit, warmupSchema } from '../email/platform';
import { senderFromRow } from '../email/scheduler';
import type { AppEnv, Member } from '../env';
import { isAdmin, isOwner, requireAdmin, requireDivision } from '../policy';
import { assertUpdated, audit, body, dateStr, fail, httpsUrl, newId, nowIso, rev, rowsToApi, text, toApi } from '../util';
import { access } from './mcc';

/**
 * Email lists: brands and their senders, contacts and consent evidence, directories, tags, the review queue for
 * published and disclosed addresses, blocked addresses and imports. Using a list needs the Marketing division plus
 * that brand's division. Sender settings, brand settings and imports are for administrators.
 * Segments, templates and mailings are in emailcampaigns.ts.
 */
export const email = new Hono<AppEnv>();
email.use('*', async (c, next) => { requireDivision(c, 'marketing'); await next(); });

const basisSchema = z.enum(CONSENT_BASIS_IDS);
const today = () => nyDate();

/** Reviewers: the marketing executive and managers, and Reviewers assigned to the brand in the Command Centre. */
export async function canReview(c: Context<AppEnv>, b: BrandRow) {
  const a = await access(c);
  return a.role === 'Executive' || a.role === 'Manager' || (a.role === 'Reviewer' && !!b.mcBrandId && a.scope.has(b.mcBrandId));
}
/** Sending and scheduling: administrators and marketing managers. */
export async function canSend(c: Context<AppEnv>) {
  if (isAdmin(c.get('member'))) return true;
  const a = await access(c);
  return a.role === 'Executive' || a.role === 'Manager';
}
/** Lawyers who approve JD Law mailings under the Law Society's marketing rules. */
export const isLicensee = (m: Member, b: BrandRow) => isOwner(m) || b.licenseeIds.includes(m.id);

/* ---------------- Brands, overview and senders ---------------- */
email.get('/brands', async c => {
  const m = c.get('member');
  const brands = (await loadBrands(c.env.DB)).filter(b => canUseBrand(m, b));
  return c.json({ brands, canSend: await canSend(c) });
});

email.put('/brands/:id', async c => {
  requireAdmin(c);
  const b = await requireBrand(c, c.req.param('id'));
  const v = await body(c, z.object({
    status: z.enum(['Setting up', 'Active', 'Paused', 'Retired']), legalName: text(200), frequencyDays: z.number().int().min(0).max(60),
    licenseeIds: z.array(z.string().min(1)).max(20).default([]), rev,
  }));
  if (v.status === 'Active') {
    const s = await c.env.DB.prepare('SELECT identity_status FROM email_senders WHERE brand = ?').bind(b.id).first<{ identity_status: string }>();
    if (s?.identity_status !== 'Verified') fail(400, 'Verify the sending domain (Check domain) before making this brand active.');
  }
  const r = await c.env.DB.prepare('UPDATE email_brands SET status = ?, legal_name = ?, frequency_days = ?, licensee_ids = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?')
    .bind(v.status, v.legalName, v.frequencyDays, JSON.stringify(v.licenseeIds), nowIso(), b.id, v.rev).run();
  assertUpdated(r, 'This brand');
  await audit(c, 'Updated email brand', `${b.name}: ${v.status}`);
  return c.json({ ok: true });
});

email.get('/overview', async c => {
  const m = c.get('member'), db = c.env.DB, d = today();
  const brands = (await loadBrands(db)).filter(b => canUseBrand(m, b));
  const [counts, senders, sent] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT brand, SUM(status = 'Subscribed') AS subscribed, SUM(status = 'Unsubscribed') AS unsubscribed,
        SUM(status = 'Subscribed' AND consent_type = 'Implied' AND implied_until < ?1) AS expired,
        SUM(status = 'Subscribed' AND consent_type = 'Implied' AND implied_until >= ?1 AND implied_until < date(?1, '+30 days')) AS expiring,
        SUM(status = 'Subscribed' AND consent_review = 'Needs review') AS needs_review
      FROM subscriptions GROUP BY brand`).bind(d),
    db.prepare('SELECT * FROM email_senders'),
    db.prepare('SELECT brand, n FROM send_counts WHERE day = ?').bind(d),
  ]);
  const suppressed = isAdmin(m) ? (await db.prepare('SELECT COUNT(*) AS n FROM suppressions').first<{ n: number }>())?.n ?? 0 : null;
  return c.json({
    providerReady: providerReady(c.env), suppressed, canSend: await canSend(c),
    brands: await Promise.all(brands.map(async b => {
      const k = counts.results.find(r => r.brand === b.id), s = senders.results.find(r => r.brand === b.id);
      return {
        id: b.id, name: b.name, status: b.status, legalName: b.legalName, frequencyDays: b.frequencyDays, licenseeIds: b.licenseeIds, rev: b.rev, canReview: await canReview(c, b),
        sender: s ? { ...senderFromRow(s, b), warmup: s.warmup_plan ? JSON.parse(String(s.warmup_plan)) : null } : null, dailyLimit: s ? effectiveLimit(s, d) : 500, maxDailyLimit: Number(s?.daily_limit ?? 500), sentToday: Number(sent.results.find(r => r.brand === b.id)?.n ?? 0),
        subscribed: Number(k?.subscribed ?? 0), unsubscribed: Number(k?.unsubscribed ?? 0), expired: Number(k?.expired ?? 0), expiring: Number(k?.expiring ?? 0), needsReview: Number(k?.needs_review ?? 0),
      };
    })),
  });
});

const FREE_MAIL = /@(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|aol|proton|protonmail)\./i;
const senderInput = z.object({
  fromName: z.string().trim().min(1, 'is required').max(100), fromEmail: z.string().trim().toLowerCase().email('must be an email address'),
  replyTo: z.union([z.string().trim().email('must be an email address'), z.literal('')]).default(''),
  postalAddress: z.string().trim().min(10, 'must be a full postal address').max(400), dailyLimit: z.number().int().min(1).max(100000),
  contactLine: z.string().trim().min(5, 'is required: a phone number, email or web address people can use to reach you').max(200),
  privacyUrl: httpsUrl, configurationSet: z.string().trim().regex(/^[A-Za-z0-9_-]{0,64}$/, 'may use letters, numbers, - and _').default(''),
  logoUrl: httpsUrl, accent: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a colour like #C14B8A').default('#C14B8A'), footerNote: text(500),
  clickTracking: z.boolean().default(true), openTracking: z.boolean().default(false), requiresLicenseeApproval: z.boolean().optional(), rev: rev.optional(),
  warmup: warmupSchema.nullable().default(null),
});

email.put('/senders/:brand', async c => {
  requireAdmin(c);
  const b = await requireBrand(c, c.req.param('brand'));
  const v = await body(c, senderInput);
  if (FREE_MAIL.test(v.fromEmail)) fail(400, 'Send from your own domain (for example news@lawgirl.ca), not a free mailbox. Gmail and Yahoo reject bulk mail that claims to come from their domains.');
  const db = c.env.DB, t = nowIso(), me = c.get('member').id;
  const cur = await db.prepare('SELECT rev, from_email, requires_licensee_approval FROM email_senders WHERE brand = ?').bind(b.id).first<{ rev: number; from_email: string; requires_licensee_approval: number }>();
  // The firm's mailings always need a lawyer's approval.
  const licensee = b.id === 'jdco' ? 1 : v.requiresLicenseeApproval === undefined ? cur?.requires_licensee_approval ?? 0 : v.requiresLicenseeApproval ? 1 : 0;
  const cols = [v.fromName, v.fromEmail, v.replyTo, v.postalAddress, v.dailyLimit, v.logoUrl, v.accent, v.footerNote, v.contactLine, v.privacyUrl, v.configurationSet, v.clickTracking ? 1 : 0, v.openTracking ? 1 : 0, licensee, v.warmup ? JSON.stringify(v.warmup) : ''];
  if (!cur) {
    await db.prepare(`INSERT INTO email_senders (brand, from_name, from_email, reply_to, postal_address, daily_limit, logo_url, accent, footer_note, contact_line, privacy_url, configuration_set, click_tracking, open_tracking, requires_licensee_approval, warmup_plan, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(b.id, ...cols, me, t).run();
  } else {
    if (!v.rev) fail(409, 'Refresh and try again; these settings already exist.');
    // A new from address has to be verified again.
    const reset = cur.from_email.split('@')[1] !== v.fromEmail.split('@')[1];
    const r = await db.prepare(`UPDATE email_senders SET from_name = ?, from_email = ?, reply_to = ?, postal_address = ?, daily_limit = ?, logo_url = ?, accent = ?, footer_note = ?, contact_line = ?, privacy_url = ?,
      configuration_set = ?, click_tracking = ?, open_tracking = ?, requires_licensee_approval = ?, warmup_plan = ?, ${reset ? "identity_status = '', identity_checked_at = NULL," : ''} updated_by = ?, updated_at = ?, rev = rev + 1 WHERE brand = ? AND rev = ?`)
      .bind(...cols, me, t, b.id, v.rev).run();
    assertUpdated(r, 'These sender settings');
  }
  await audit(c, 'Updated email sender', `${b.id}: ${v.fromEmail}`);
  return c.json({ ok: true });
});

email.post('/senders/:brand/check', async c => {
  requireAdmin(c);
  const b = await requireBrand(c, c.req.param('brand'));
  const db = c.env.DB;
  const s = await db.prepare('SELECT * FROM email_senders WHERE brand = ?').bind(b.id).first<Record<string, string>>();
  if (!s) fail(400, 'Save the sender settings first.');
  const domain = s!.from_email.split('@')[1];
  const r = await checkIdentity(c.env, domain);
  const status = r.verified && /^SUCCESS/.test(r.dkim) && /^SUCCESS/.test(r.mailFromStatus) ? 'Verified' : /FAILED/.test(`${r.dkim} ${r.mailFromStatus}`) ? 'Failed' : 'Pending';
  const t = nowIso();
  const stmts = [db.prepare('UPDATE email_senders SET identity_status = ?, identity_checked_at = ? WHERE brand = ?').bind(status, t, b.id)];
  // A brand being set up becomes active once its domain is verified and its sender is complete.
  if (status === 'Verified' && b.status === 'Setting up' && s!.postal_address && s!.contact_line)
    stmts.push(db.prepare("UPDATE email_brands SET status = 'Active', updated_at = ?, rev = rev + 1 WHERE id = ? AND status = 'Setting up'").bind(t, b.id));
  await db.batch(stmts);
  return c.json({ domain, identityStatus: status, ...r });
});

/* ---------------- Subscribers ---------------- */
const SUB_COLS = `s.id, s.number, s.email, s.first_name, s.last_name, s.company, s.phone, s.job_title, s.organization_type, s.industry, s.city, s.province, s.country, s.website, s.email_status, s.email_check_note, s.rev,
  sub.status, sub.consent_type, sub.consent_basis, sub.consent_review, sub.consent_date, sub.consent_source, sub.implied_until, sub.unsubscribed_at, sub.unsubscribe_source`;

email.get('/lists/:brand/subscribers', async c => {
  const b = await requireBrand(c, c.req.param('brand'));
  const qp = (k: string) => (c.req.query(k) || '').trim();
  const q = qp('q'), status = qp('status'), page = Math.max(0, Number(c.req.query('page')) || 0), d = today();
  const where = ['sub.brand = ?'], args: unknown[] = [b.id];
  if (q) { where.push("(s.email LIKE ? OR (s.first_name || ' ' || s.last_name || ' ' || s.company || ' ' || s.job_title) LIKE ?)"); args.push(`%${q}%`, `%${q}%`); }
  if (status === 'Subscribed' || status === 'Unsubscribed') { where.push('sub.status = ?'); args.push(status); }
  if (status === 'Expired') { where.push("sub.status = 'Subscribed' AND sub.consent_type = 'Implied' AND sub.implied_until < ?"); args.push(d); }
  if (status === 'Suppressed') { where.push("EXISTS (SELECT 1 FROM suppressions x WHERE x.email = s.email AND x.brand IN ('', ?))"); args.push(b.id); }
  if (qp('basis')) { where.push('sub.consent_basis = ?'); args.push(qp('basis')); }
  if (qp('review')) { where.push('sub.consent_review = ?'); args.push(qp('review')); }
  if (qp('tag')) { where.push('EXISTS (SELECT 1 FROM email_subscriber_tags st WHERE st.subscriber_id = s.id AND st.tag_id = ?)'); args.push(qp('tag')); }
  if (qp('directory')) { where.push('EXISTS (SELECT 1 FROM email_directory_members dm WHERE dm.subscriber_id = s.id AND dm.directory_id = ?)'); args.push(qp('directory')); }
  const sql = `FROM subscriptions sub JOIN subscribers s ON s.id = sub.subscriber_id WHERE ${where.join(' AND ')}`;
  const db = c.env.DB;
  const [rows, total] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT ${SUB_COLS}, (SELECT reason FROM suppressions x WHERE x.email = s.email AND x.brand IN ('', ?) LIMIT 1) AS suppressed,
      (SELECT json_group_array(tg.name) FROM email_subscriber_tags st JOIN email_tags tg ON tg.id = st.tag_id WHERE st.subscriber_id = s.id AND tg.brand = ?) AS tags
      ${sql} ORDER BY s.email LIMIT 100 OFFSET ?`).bind(b.id, b.id, ...args, page * 100),
    db.prepare(`SELECT COUNT(*) AS n ${sql}`).bind(...args),
  ]);
  return c.json({ subscribers: rows.results.map(r => ({ ...toApi<Record<string, unknown>>(r), tags: JSON.parse(String(r.tags || '[]')) })), total: Number(total.results[0]?.n ?? 0), page, pageSize: 100 });
});

const personFields = {
  firstName: text(100), lastName: text(100), company: text(200), phone: text(60), jobTitle: text(150), organizationType: text(100), industry: text(100),
  city: text(100), province: text(60), country: z.string().trim().max(60).default('CA'), website: text(300),
};
const evidenceFields = {
  basis: basisSchema, consentDate: dateStr, consentSource: z.string().trim().min(3, 'is required: say how they gave consent').max(1000),
  sourceUrl: text(500), relevanceNote: text(500), noSolicitationChecked: z.boolean().default(false), requestWording: text(1000),
};
type EvidenceInput = { basis: ConsentBasis; consentDate: string; consentSource: string; sourceUrl: string; relevanceNote: string; noSolicitationChecked: boolean; requestWording: string };
function toEvidence(v: EvidenceInput, method: string): Evidence {
  if (v.consentDate > today()) fail(400, 'The consent date can’t be in the future.');
  const until = impliedUntil(v.basis, v.consentDate);
  if (until && until < today()) fail(400, 'That implied consent has already ended. You need express consent to email this person.');
  const e: Evidence = { basis: v.basis, consentDate: v.consentDate, method, notes: v.consentSource, sourceUrl: v.sourceUrl, relevanceNote: v.relevanceNote, noSolicitationChecked: v.noSolicitationChecked, requestWording: v.requestWording };
  const problem = evidenceProblem(e);
  if (problem) fail(400, problem);
  return e;
}
type PersonValues = { firstName: string; lastName: string; company: string; phone: string; jobTitle: string; organizationType: string; industry: string; city: string; province: string; country: string; website: string };
const personValues = (v: PersonValues) => [v.firstName, v.lastName, v.company, v.phone, v.jobTitle, v.organizationType, v.industry, v.city, v.province, v.country || 'CA', v.website];
const PERSON_COLS = 'first_name, last_name, company, phone, job_title, organization_type, industry, city, province, country, website';

async function setTags(db: D1Database, brand: string, subscriberId: string, names: string[]) {
  const t = nowIso(), clean = [...new Set(names.map(n => n.trim()).filter(Boolean).map(n => n.slice(0, 60)))].slice(0, 30);
  // Only tags taken off are removed, so the tags kept keep the date they were added (it starts “tag added” automations).
  const stmts = [db.prepare('DELETE FROM email_subscriber_tags WHERE subscriber_id = ? AND tag_id IN (SELECT id FROM email_tags WHERE brand = ? AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE j.value = email_tags.name COLLATE NOCASE))').bind(subscriberId, brand, JSON.stringify(clean))];
  for (const n of clean) stmts.push(
    db.prepare('INSERT OR IGNORE INTO email_tags (id, brand, name, created_at) VALUES (?, ?, ?, ?)').bind(newId(), brand, n, t),
    db.prepare(`INSERT OR IGNORE INTO email_subscriber_tags (tag_id, subscriber_id, added_at) SELECT id, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM email_tags WHERE brand = ? AND name = ?`).bind(subscriberId, brand, n),
  );
  await db.batch(stmts);
}

email.post('/lists/:brand/subscribers', async c => {
  const b = await requireBrand(c, c.req.param('brand'));
  const v = await body(c, z.object({ email: z.string().trim().toLowerCase(), ...personFields, ...evidenceFields, resubscribe: z.boolean().optional(), tags: z.array(z.string().max(60)).max(30).default([]), directoryId: z.string().optional() }));
  if (!isEmailAddress(v.email)) fail(400, 'That isn’t a valid email address.');
  const ev = toEvidence(v, 'manual');
  const db = c.env.DB, t = nowIso(), me = c.get('member').id;
  const sup = await db.prepare("SELECT reason, brand FROM suppressions WHERE email = ? AND brand IN ('', ?)").bind(v.email, b.id).first<{ reason: string; brand: string }>();
  if (sup) fail(409, `This address is blocked (${sup.reason.toLowerCase()}${sup.brand ? ' for this brand' : ''}). It can’t be added${sup.brand ? '' : ' to any list'}.`);
  let s = await db.prepare('SELECT id FROM subscribers WHERE email = ?').bind(v.email).first<{ id: string }>();
  const existing = s ? await db.prepare('SELECT status, unsubscribed_at FROM subscriptions WHERE subscriber_id = ? AND brand = ?').bind(s.id, b.id).first<{ status: string; unsubscribed_at: string | null }>() : null;
  if (existing?.status === 'Subscribed') fail(409, 'This person is already on the list.');
  if (existing?.status === 'Unsubscribed') {
    // People who unsubscribed can come back only by giving express consent again, after they unsubscribed.
    if (!v.resubscribe || basisInfo(v.basis)!.type !== 'Express' || v.consentDate < nyDate(new Date(String(existing.unsubscribed_at))))
      fail(409, 'This person unsubscribed. Add them again only with new express consent dated after they unsubscribed, and confirm the resubscription.');
  }
  if (v.directoryId && !(await db.prepare('SELECT 1 FROM email_directories WHERE id = ? AND brand = ?').bind(v.directoryId, b.id).first())) fail(400, 'Choose a directory of this brand.');
  const stmts: D1PreparedStatement[] = [];
  if (!s) {
    s = { id: newId() };
    stmts.push(db.prepare(`INSERT INTO subscribers (id, email, ${PERSON_COLS}, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(s.id, v.email, ...personValues(v), me, t, t));
  }
  stmts.push(...consentStatements(db, { subscriberId: s.id, brand: b.id, actorId: me, source: 'staff', change: existing ? 'resubscribed' : 'subscribed', fromValue: existing?.status }, ev));
  if (v.directoryId) stmts.push(db.prepare('INSERT OR IGNORE INTO email_directory_members (directory_id, subscriber_id, added_at) VALUES (?, ?, ?)').bind(v.directoryId, s.id, t));
  await db.batch(stmts);
  if (v.tags.length) await setTags(db, b.id, s.id, v.tags);
  await audit(c, existing ? 'Resubscribed email contact' : 'Added email subscriber', `${b.id}: ${v.email}`);
  return c.json({ id: s.id, review: basisInfo(v.basis)!.review }, 201);
});

/** One contact as seen from one brand: details, that brand's subscription, evidence and history. Never other brands. */
email.get('/subscribers/:id', async c => {
  const b = await requireBrand(c, c.req.query('brand') || '');
  const db = c.env.DB, id = c.req.param('id');
  const row = await db.prepare(`SELECT ${SUB_COLS}, sub.reviewed_at, rv.name AS reviewed_by_name FROM subscriptions sub JOIN subscribers s ON s.id = sub.subscriber_id LEFT JOIN members rv ON rv.id = sub.reviewed_by WHERE s.id = ? AND sub.brand = ?`)
    .bind(id, b.id).first<Record<string, unknown>>();
  if (!row) fail(404, 'Subscriber not found.');
  const [evidence, log, tags, dirs, mails] = await db.batch<Record<string, unknown>>([
    db.prepare('SELECT e.*, m.name AS obtained_by_name FROM consent_evidence e LEFT JOIN members m ON m.id = e.obtained_by WHERE e.subscriber_id = ? AND e.brand = ? ORDER BY e.created_at DESC LIMIT 20').bind(id, b.id),
    db.prepare('SELECT l.*, m.name AS actor_name FROM consent_log l LEFT JOIN members m ON m.id = l.actor_id WHERE l.subscriber_id = ? AND l.brand = ? ORDER BY l.at DESC LIMIT 50').bind(id, b.id),
    db.prepare('SELECT tg.name FROM email_subscriber_tags st JOIN email_tags tg ON tg.id = st.tag_id WHERE st.subscriber_id = ? AND tg.brand = ? ORDER BY tg.name').bind(id, b.id),
    db.prepare('SELECT d.id, d.name FROM email_directory_members dm JOIN email_directories d ON d.id = dm.directory_id WHERE dm.subscriber_id = ? AND d.brand = ?').bind(id, b.id),
    db.prepare('SELECT ml.id, ml.name, r.status, r.skip_reason, r.sent_at, r.delivered_at, r.first_click_at, r.bounced, r.complained FROM mailing_recipients r JOIN mailings ml ON ml.id = r.mailing_id WHERE r.subscriber_id = ? AND ml.brand = ? ORDER BY ml.started_at DESC LIMIT 30').bind(id, b.id),
  ]);
  return c.json({
    subscriber: toApi(row), evidence: rowsToApi(evidence.results), log: rowsToApi(log.results), tags: tags.results.map(r => r.name),
    directories: rowsToApi(dirs.results), mailings: rowsToApi(mails.results),
  });
});

email.patch('/subscribers/:id', async c => {
  const v = await body(c, z.object({ ...personFields, rev }));
  const id = c.req.param('id'), m = c.get('member');
  const brands = await loadBrands(c.env.DB);
  const { results } = await c.env.DB.prepare('SELECT brand FROM subscriptions WHERE subscriber_id = ?').bind(id).all<{ brand: string }>();
  if (!results.some(r => brands.some(b => b.id === r.brand && canUseBrand(m, b)))) fail(404, 'Subscriber not found.');
  const r = await c.env.DB.prepare('UPDATE subscribers SET first_name = ?, last_name = ?, company = ?, phone = ?, job_title = ?, organization_type = ?, industry = ?, city = ?, province = ?, country = ?, website = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?')
    .bind(...personValues(v), nowIso(), id, v.rev).run();
  assertUpdated(r, 'This subscriber');
  return c.json({ ok: true });
});

email.put('/subscribers/:id/tags', async c => {
  const v = await body(c, z.object({ brand: z.string(), tags: z.array(z.string().max(60)).max(30) }));
  const b = await requireBrand(c, v.brand);
  if (!(await c.env.DB.prepare('SELECT 1 FROM subscriptions WHERE subscriber_id = ? AND brand = ?').bind(c.req.param('id'), b.id).first())) fail(404, 'Subscriber not found.');
  await setTags(c.env.DB, b.id, c.req.param('id'), v.tags);
  return c.json({ ok: true });
});

/** Record a new consent basis (with evidence) for someone still subscribed, e.g. implied consent that became express. */
email.post('/subscribers/:id/subscriptions/:brand', async c => {
  const b = await requireBrand(c, c.req.param('brand'));
  const v = await body(c, z.object(evidenceFields));
  const ev = toEvidence(v, 'manual');
  const db = c.env.DB, id = c.req.param('id');
  const cur = await db.prepare('SELECT status, consent_basis FROM subscriptions WHERE subscriber_id = ? AND brand = ?').bind(id, b.id).first<{ status: string; consent_basis: string }>();
  if (!cur) fail(404, 'Subscriber not found.');
  if (cur!.status !== 'Subscribed') fail(409, 'This person unsubscribed. Use Add person with new express consent to bring them back.');
  await db.batch(consentStatements(db, { subscriberId: id, brand: b.id, actorId: c.get('member').id, source: 'staff', change: 'basis_changed', fromValue: cur!.consent_basis }, ev));
  await audit(c, 'Changed email consent basis', `${b.id}: ${cur!.consent_basis} → ${v.basis}`);
  return c.json({ ok: true });
});

email.post('/lists/:brand/subscribers/:id/unsubscribe', async c => {
  const b = await requireBrand(c, c.req.param('brand'));
  const m = c.get('member');
  const changed = await unsubscribe(c.env, { subscriberId: c.req.param('id'), brand: b.id, label: `Staff: ${m.name}`, source: 'staff', actorId: m.id });
  if (!changed) fail(409, 'This person isn’t subscribed.');
  await audit(c, 'Unsubscribed email contact', b.id);
  return c.json({ ok: true });
});

/** Bring in marketing contacts who gave email permission and belong to this brand, on the consent basis chosen. */
email.post('/lists/:brand/from-contacts', async c => {
  const b = await requireBrand(c, c.req.param('brand'));
  const v = await body(c, z.object({ basis: z.enum(['express_written', 'express_oral', 'implied_ebr_purchase', 'implied_ebr_inquiry', 'implied_nbr']), consentDate: dateStr.optional() }));
  if (!b.campaignBrand) fail(400, 'Marketing contacts aren’t tagged with this brand yet.');
  const db = c.env.DB, t = nowIso(), me = c.get('member').id, d = today();
  const { results } = await db.prepare(`SELECT x.id, lower(x.email) AS email, x.name, x.permission_date, x.permission_evidence FROM mk_contacts x
    WHERE x.status = 'Active' AND x.email <> '' AND x.email_permission = 'Granted' AND EXISTS (SELECT 1 FROM json_each(x.brands) WHERE value = ?)
    AND NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.email = x.email AND s.brand IN ('', ?))`).bind(b.campaignBrand, b.id).all<Record<string, string>>();
  let added = 0, expired = 0;
  for (const x of results) {
    const date = (x.permission_date || v.consentDate || d).slice(0, 10);
    const until = impliedUntil(v.basis, date);
    if (date > d || (until && until < d)) { expired++; continue; }
    const s = await db.prepare('SELECT id FROM subscribers WHERE email = ?').bind(x.email).first<{ id: string }>();
    // Never re-subscribes anyone who unsubscribed, and leaves people already on the list as they are.
    if (s && (await db.prepare('SELECT 1 FROM subscriptions WHERE subscriber_id = ? AND brand = ?').bind(s.id, b.id).first())) continue;
    const id = s?.id ?? newId();
    const [first, ...rest] = x.name.split(' ');
    const stmts = s ? [] : [db.prepare('INSERT INTO subscribers (id, email, first_name, last_name, contact_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, x.email, first, rest.join(' '), x.id, me, t, t)];
    stmts.push(...consentStatements(db, { subscriberId: id, brand: b.id, actorId: me, source: 'staff', change: 'subscribed' },
      { basis: v.basis, consentDate: date, method: 'marketing_contact', notes: `Marketing contact: ${x.permission_evidence || 'permission Granted'}` }));
    await db.batch(stmts);
    added++;
  }
  await audit(c, 'Added marketing contacts to email list', `${b.id}: ${added} (${v.basis})`);
  return c.json({ added, eligible: results.length, expired });
});

/* ---------------- Tags and directories ---------------- */
email.get('/tags', async c => {
  const b = await requireBrand(c, c.req.query('brand') || '');
  const { results } = await c.env.DB.prepare('SELECT tg.id, tg.name, (SELECT COUNT(*) FROM email_subscriber_tags st WHERE st.tag_id = tg.id) AS members FROM email_tags tg WHERE tg.brand = ? ORDER BY tg.name').bind(b.id).all();
  return c.json({ tags: rowsToApi(results) });
});

email.get('/directories', async c => {
  const b = await requireBrand(c, c.req.query('brand') || '');
  const { results } = await c.env.DB.prepare(`SELECT d.*, m.name AS created_by_name, (SELECT COUNT(*) FROM email_directory_members dm WHERE dm.directory_id = d.id) AS members,
      (SELECT COUNT(*) FROM email_directory_members dm JOIN subscriptions sub ON sub.subscriber_id = dm.subscriber_id AND sub.brand = d.brand WHERE dm.directory_id = d.id AND sub.status = 'Subscribed' AND sub.consent_review = 'Needs review') AS needs_review
    FROM email_directories d LEFT JOIN members m ON m.id = d.created_by WHERE d.brand = ? ORDER BY d.archived_at IS NOT NULL, d.name`).bind(b.id).all();
  return c.json({ directories: rowsToApi(results) });
});
const directoryInput = z.object({ name: z.string().trim().min(1, 'is required').max(150), description: text(1000), sourceSummary: text(1000) });
email.post('/directories', async c => {
  const v = await body(c, directoryInput.extend({ brand: z.string() }));
  const b = await requireBrand(c, v.brand);
  const id = newId();
  try {
    await c.env.DB.prepare('INSERT INTO email_directories (id, brand, name, description, source_summary, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, b.id, v.name, v.description, v.sourceSummary, c.get('member').id, nowIso()).run();
  } catch { fail(409, 'This brand already has a directory with that name.'); }
  await audit(c, 'Created email directory', `${b.id}: ${v.name}`);
  return c.json({ id }, 201);
});
email.patch('/directories/:id', async c => {
  const v = await body(c, directoryInput.extend({ archived: z.boolean().default(false), rev }));
  const d = await c.env.DB.prepare('SELECT brand, archived_at FROM email_directories WHERE id = ?').bind(c.req.param('id')).first<{ brand: string; archived_at: string | null }>();
  if (!d) fail(404, 'Directory not found.');
  await requireBrand(c, d!.brand);
  const r = await c.env.DB.prepare('UPDATE email_directories SET name = ?, description = ?, source_summary = ?, archived_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?')
    .bind(v.name, v.description, v.sourceSummary, v.archived ? d!.archived_at ?? nowIso() : null, c.req.param('id'), v.rev).run();
  assertUpdated(r, 'This directory');
  return c.json({ ok: true });
});

/* ---------------- Review queue (published and disclosed addresses) ---------------- */
email.get('/review', async c => {
  const b = await requireBrand(c, c.req.query('brand') || '');
  const dir = c.req.query('directory') || '';
  const { results } = await c.env.DB.prepare(`SELECT s.id, s.email, s.first_name, s.last_name, s.company, s.job_title, s.organization_type, s.industry, s.province, s.email_status,
      sub.consent_basis, sub.consent_date, e.source_url, e.relevance_note, e.no_solicitation_checked, e.notes, e.created_at AS evidence_at, m.name AS obtained_by_name
    FROM subscriptions sub JOIN subscribers s ON s.id = sub.subscriber_id LEFT JOIN consent_evidence e ON e.id = sub.latest_evidence_id LEFT JOIN members m ON m.id = e.obtained_by
    WHERE sub.brand = ? AND sub.status = 'Subscribed' AND sub.consent_review = 'Needs review'
    ${dir ? 'AND EXISTS (SELECT 1 FROM email_directory_members dm WHERE dm.subscriber_id = s.id AND dm.directory_id = ?)' : ''}
    ORDER BY e.source_url, s.email LIMIT 500`).bind(b.id, ...(dir ? [dir] : [])).all();
  return c.json({ items: rowsToApi(results), canReview: await canReview(c, b) });
});

email.post('/review', async c => {
  const v = await body(c, z.object({ brand: z.string(), action: z.enum(['approve', 'reject']), ids: z.array(z.string().min(1)).min(1).max(500), note: text(500) }));
  const b = await requireBrand(c, v.brand);
  if (!(await canReview(c, b))) fail(403, 'Only reviewers and marketing managers can approve consent evidence.');
  const db = c.env.DB, t = nowIso(), me = c.get('member').id, to = v.action === 'approve' ? 'Approved' : 'Rejected';
  let changed = 0;
  for (let i = 0; i < v.ids.length; i += 100) {
    const stmts: D1PreparedStatement[] = [];
    for (const id of v.ids.slice(i, i + 100)) {
      stmts.push(
        db.prepare(`UPDATE subscriptions SET consent_review = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE subscriber_id = ? AND brand = ? AND consent_review = 'Needs review'`).bind(to, me, t, t, id, b.id),
        db.prepare(`INSERT INTO consent_log (id, subscriber_id, brand, change, from_value, to_value, source, actor_id, at) SELECT ?, ?, ?, 'reviewed', 'Needs review', ?, 'staff', ?, ? WHERE changes() > 0`).bind(newId(), id, b.id, v.note ? `${to}: ${v.note}` : to, me, t),
      );
    }
    const res = await db.batch(stmts);
    changed += res.filter((_, j) => j % 2 === 0).reduce((n, r) => n + r.meta.changes, 0);
  }
  await audit(c, v.action === 'approve' ? 'Approved consent evidence' : 'Rejected consent evidence', `${b.id}: ${changed}`);
  return c.json({ changed });
});

/* ---------------- Blocked addresses ---------------- */
email.get('/suppressions', async c => {
  const m = c.get('member'), q = (c.req.query('q') || '').trim();
  const mine = (await loadBrands(c.env.DB)).filter(b => canUseBrand(m, b)).map(b => b.id);
  const where: string[] = [], args: unknown[] = [];
  if (q) { where.push('x.email LIKE ?'); args.push(`%${q}%`); }
  // Others' blocked addresses stay private: staff see blocks for their brands, and every-brand blocks only for people on their lists.
  if (!isAdmin(m)) {
    const marks = mine.map(() => '?').join(',') || "''";
    where.push(`(x.brand IN (${marks}) OR (x.brand = '' AND EXISTS (SELECT 1 FROM subscribers s JOIN subscriptions sub ON sub.subscriber_id = s.id WHERE s.email = x.email AND sub.brand IN (${marks}))))`);
    args.push(...mine, ...mine);
  }
  const { results } = await c.env.DB.prepare(`SELECT x.*, b.name AS brand_name FROM suppressions x LEFT JOIN email_brands b ON b.id = x.brand ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY x.created_at DESC LIMIT 200`).bind(...args).all();
  return c.json({ suppressions: rowsToApi(results) });
});
email.post('/suppressions', async c => {
  const v = await body(c, z.object({ email: z.string().trim().toLowerCase(), detail: text(300), brand: z.string().default('') }));
  if (!isEmailAddress(v.email)) fail(400, 'That isn’t a valid email address.');
  if (v.brand) await requireBrand(c, v.brand);
  const db = c.env.DB, t = nowIso(), me = c.get('member').id;
  const r = await db.prepare("INSERT OR IGNORE INTO suppressions (email, brand, reason, detail, created_by, created_at) VALUES (?, ?, 'Manual', ?, ?, ?)").bind(v.email, v.brand, v.detail, me, t).run();
  if (r.meta.changes) {
    const { results } = await db.prepare(`SELECT sub.subscriber_id, sub.brand FROM subscriptions sub JOIN subscribers s ON s.id = sub.subscriber_id WHERE s.email = ? ${v.brand ? 'AND sub.brand = ?' : ''}`).bind(v.email, ...(v.brand ? [v.brand] : [])).all<{ subscriber_id: string; brand: string }>();
    if (results.length) await db.batch(results.map(x => logStatement(db, { subscriberId: x.subscriber_id, brand: x.brand, change: 'suppressed', to: 'Manual', source: 'staff', actorId: me })));
  }
  await audit(c, 'Blocked email address', `${v.email}${v.brand ? ` (${v.brand})` : ''}`);
  return c.json({ ok: true }, 201);
});
email.post('/suppressions/remove', async c => {
  requireAdmin(c);
  const v = await body(c, z.object({ email: z.string().trim().toLowerCase(), brand: z.string().default('') }));
  const s = await c.env.DB.prepare('SELECT reason FROM suppressions WHERE email = ? AND brand = ?').bind(v.email, v.brand).first<{ reason: string }>();
  if (!s) fail(404, 'That address isn’t blocked.');
  // A spam complaint is the recipient's own decision; it stays.
  if (s!.reason === 'Complaint') fail(403, 'This person reported your email as spam. They can’t be unblocked.');
  await c.env.DB.prepare('DELETE FROM suppressions WHERE email = ? AND brand = ?').bind(v.email, v.brand).run();
  await audit(c, 'Unblocked email address', v.email);
  return c.json({ ok: true });
});

/* ---------------- Bulk import ---------------- */
email.get('/imports', async c => {
  const m = c.get('member'), brands = await loadBrands(c.env.DB);
  const { results } = await c.env.DB.prepare('SELECT i.*, m.name AS created_by_name FROM subscriber_imports i JOIN members m ON m.id = i.created_by ORDER BY i.created_at DESC LIMIT 100').all<Record<string, unknown>>();
  return c.json({ imports: results.filter(r => brands.some(b => b.id === r.brand && canUseBrand(m, b))).map(r => ({ ...toApi<Record<string, unknown>>(r), errors: JSON.parse(String(r.errors)), chunks: undefined })) });
});

const importOptions = z.object({
  directoryId: z.string().default(''), tag: text(60), sourceUrl: text(500), relevanceNote: text(500), noSolicitationChecked: z.boolean().default(false),
});
type ImportOptions = z.infer<typeof importOptions>;
const importHead = z.object({
  brand: z.string(), basis: basisSchema, consentDate: dateStr, consentSource: z.string().trim().min(5, 'is required: say where these people gave consent').max(300),
}).merge(importOptions);

email.post('/imports', async c => {
  requireAdmin(c);
  const v = await body(c, importHead.extend({
    filename: text(200), totalRows: z.number().int().min(1).max(500000),
    attest: z.literal(true, { errorMap: () => ({ message: 'Confirm that everyone on this list gave consent and that it isn’t a bought or rented list.' }) }),
  }));
  const b = await requireBrand(c, v.brand);
  if (v.consentDate > today()) fail(400, 'The consent date can’t be in the future.');
  if (v.directoryId && !(await c.env.DB.prepare('SELECT 1 FROM email_directories WHERE id = ? AND brand = ?').bind(v.directoryId, b.id).first())) fail(400, 'Choose a directory of this brand.');
  if (REVIEW_BASES.includes(v.basis)) {
    if (v.relevanceNote.length < 5) fail(400, 'Say how your emails relate to these people’s business roles (the relevance note).');
    if (v.basis === 'implied_published' && !v.noSolicitationChecked) fail(400, 'Confirm the pages don’t say the people don’t want unsolicited email.');
  }
  const id = newId(), info = basisInfo(v.basis)!;
  const opts: ImportOptions = { directoryId: v.directoryId, tag: v.tag, sourceUrl: v.sourceUrl, relevanceNote: v.relevanceNote, noSolicitationChecked: v.noSolicitationChecked };
  await c.env.DB.prepare("INSERT INTO subscriber_imports (id, brand, filename, consent_type, consent_basis, consent_date, consent_source, total_rows, status, options, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?, ?)")
    .bind(id, b.id, v.filename, info.type, v.basis, v.consentDate, v.consentSource, v.totalRows, JSON.stringify(opts), c.get('member').id, nowIso()).run();
  return c.json({ id }, 201);
});

const rowSchema = z.object({
  email: z.string().max(320).default(''), firstName: text(100), lastName: text(100), company: text(200), phone: text(60), jobTitle: text(150), organizationType: text(100), industry: text(100),
  city: text(100), province: text(60), country: text(60), website: text(300), sourceUrl: text(500), consentDate: z.string().max(40).default(''), consentSource: text(300),
  custom: z.record(z.string().regex(FIELD_KEY), z.string().max(500)).default({}),
});
type Row = z.infer<typeof rowSchema>;
/** Normalise common date formats from exports to YYYY-MM-DD; '' if unreadable. */
function toDate(s: string) {
  const t = s.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0, 10);
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? '' : new Date(ms).toISOString().slice(0, 10);
}
type Problem = { row: number; email: string; message: string };
type Sub = { id: string; email: string; first_name: string; last_name: string; company: string; phone: string; job_title: string; organization_type: string; industry: string; city: string; province: string; country: string; website: string };

/** Sort a chunk of rows into new, already on the list, and skipped (with the reason). Writes nothing. */
async function classify(c: Context<AppEnv>, brand: string, head: { basis: ConsentBasis; consent_date: string; consent_source: string } & ImportOptions, rows: Row[], index: number) {
  const db = c.env.DB, d = today();
  const problems: Problem[] = [];
  const seen = new Map<string, { row: number; r: Row; date: string; sourceUrl: string }>();
  rows.forEach((r, i) => {
    const row = index * IMPORT_CHUNK + i + 2; // spreadsheet row (after the header)
    const em = r.email.trim().toLowerCase().replace(/^mailto:/, '');
    if (!isEmailAddress(em)) return problems.push({ row, email: r.email, message: 'Not a valid email address' });
    const date = r.consentDate ? toDate(r.consentDate) : head.consent_date;
    if (!date || date > d) return problems.push({ row, email: em, message: 'Consent date missing or in the future' });
    const until = impliedUntil(head.basis, date);
    if (until && until < d) return problems.push({ row, email: em, message: 'Implied consent has ended' });
    if (seen.has(em)) return problems.push({ row, email: em, message: 'Repeated in this file' });
    const sourceUrl = r.sourceUrl || head.sourceUrl;
    if (head.basis === 'implied_published' && !/^https:\/\/\S+$/i.test(sourceUrl)) return problems.push({ row, email: em, message: 'Missing evidence: link to the page where the address is published' });
    seen.set(em, { row, r, date, sourceUrl });
  });
  const emails = [...seen.keys()];
  const subs = new Map<string, Sub>(), status = new Map<string, string>(), blocked = new Set<string>();
  for (let i = 0; i < emails.length; i += 90) {
    const part = emails.slice(i, i + 90), marks = part.map(() => '?').join(',');
    const [a, b, x] = await db.batch<Record<string, string>>([
      db.prepare(`SELECT id, lower(email) AS email, ${PERSON_COLS} FROM subscribers WHERE email IN (${marks})`).bind(...part),
      db.prepare(`SELECT lower(s.email) AS email, sub.status FROM subscriptions sub JOIN subscribers s ON s.id = sub.subscriber_id WHERE sub.brand = ? AND s.email IN (${marks})`).bind(brand, ...part),
      db.prepare(`SELECT lower(email) AS email FROM suppressions WHERE brand IN ('', ?) AND email IN (${marks})`).bind(brand, ...part),
    ]);
    for (const r of a.results) subs.set(r.email, r as never);
    for (const r of b.results) status.set(r.email, r.status);
    for (const r of x.results) blocked.add(r.email);
  }
  const checks = await checkAddresses(emails.filter(e => !blocked.has(e) && status.get(e) !== 'Unsubscribed'), c.env.ENVIRONMENT !== 'development' || addressDeps.forceLookups);
  const add: { em: string; row: number; r: Row; date: string; sourceUrl: string; sub: Sub | undefined }[] = [], existing: { em: string; r: Row; sub: Sub }[] = [];
  let fresh = 0;
  for (const [em, x] of seen) {
    if (blocked.has(em)) { problems.push({ row: x.row, email: em, message: 'Blocked (earlier bounce, complaint or manual block)' }); continue; }
    if (status.get(em) === 'Unsubscribed') { problems.push({ row: x.row, email: em, message: 'Unsubscribed earlier; not re-added' }); continue; }
    const chk = checks.get(em);
    if (chk?.status === 'Invalid') { problems.push({ row: x.row, email: em, message: `Address check: ${chk.note}` }); continue; }
    const sub = subs.get(em);
    if (status.get(em) === 'Subscribed') { existing.push({ em, r: x.r, sub: sub! }); continue; }
    if (!sub) fresh++;
    add.push({ em, ...x, sub });
  }
  return { problems, add, existing, checks, counts: { newContacts: fresh, addedToList: add.length, alreadyOnList: existing.length, skipped: problems.length } };
}

/** Dry run: what an import would do, without writing anything. */
email.post('/imports/dry-run', async c => {
  requireAdmin(c);
  const v = await body(c, importHead.extend({ index: z.number().int().min(0), rows: z.array(rowSchema).max(IMPORT_CHUNK) }));
  const b = await requireBrand(c, v.brand);
  const r = await classify(c, b.id, { ...v, consent_date: v.consentDate, consent_source: v.consentSource }, v.rows, v.index);
  const reasons: Record<string, number> = {};
  for (const p of r.problems) { const k = p.message.replace(/^Address check: .*/, 'Address failed checks'); reasons[k] = (reasons[k] ?? 0) + 1; }
  const risky = [...r.checks.values()].filter(x => x.status === 'Risky').length;
  return c.json({ ...r.counts, risky, reasons, needsReview: REVIEW_BASES.includes(v.basis) ? r.add.length : 0, errors: r.problems.slice(0, 50) });
});

email.post('/imports/:id/chunks', async c => {
  requireAdmin(c);
  const v = await body(c, z.object({ index: z.number().int().min(0), rows: z.array(rowSchema).max(IMPORT_CHUNK) }));
  const db = c.env.DB, id = c.req.param('id'), t = nowIso(), me = c.get('member').id;
  const imp = await db.prepare('SELECT * FROM subscriber_imports WHERE id = ?').bind(id).first<Record<string, string>>();
  if (!imp) fail(404, 'Import not found.');
  await requireBrand(c, imp!.brand);
  if (imp!.created_by !== me) fail(403, 'Only the person who started this import can add to it.');
  if (imp!.status !== 'Open') fail(409, 'This import is already finished.');
  const done = JSON.parse(imp!.chunks) as number[];
  if (done.includes(v.index)) return c.json({ duplicate: true, added: 0, existing: 0, skipped: 0, errors: [] });
  const opts = importOptions.parse(JSON.parse(imp!.options || '{}'));
  const basis = (imp!.consent_basis || 'express_written') as ConsentBasis;
  const r = await classify(c, imp!.brand, { basis, consent_date: imp!.consent_date, consent_source: imp!.consent_source, ...opts }, v.rows, v.index);

  const stmts: D1PreparedStatement[] = [];
  const fill = (sid: string, s: Sub | undefined, x: Row) => {
    if (!s) return;
    const merged = { firstName: s.first_name || x.firstName, lastName: s.last_name || x.lastName, company: s.company || x.company, phone: s.phone || x.phone, jobTitle: s.job_title || x.jobTitle,
      organizationType: s.organization_type || x.organizationType, industry: s.industry || x.industry, city: s.city || x.city, province: s.province || x.province, country: s.country || x.country, website: s.website || x.website };
    if (personValues(merged).join('\u0001') !== personValues({ firstName: s.first_name, lastName: s.last_name, company: s.company, phone: s.phone, jobTitle: s.job_title, organizationType: s.organization_type, industry: s.industry, city: s.city, province: s.province, country: s.country, website: s.website }).join('\u0001'))
      stmts.push(db.prepare('UPDATE subscribers SET first_name = ?, last_name = ?, company = ?, phone = ?, job_title = ?, organization_type = ?, industry = ?, city = ?, province = ?, country = ?, website = ?, updated_at = ?, rev = rev + 1 WHERE id = ?')
        .bind(...personValues(merged), t, sid));
  };
  const fieldKeys = new Set((await db.prepare('SELECT key FROM email_fields WHERE brand = ?').bind(imp!.brand).all<{ key: string }>()).results.map(f => f.key));
  const extras = (sid: string, em: string, x?: Row) => {
    // Custom field values for the brand's own fields; other keys are ignored. Blank cells don't clear a value.
    const custom = Object.fromEntries(Object.entries(x?.custom ?? {}).filter(([k, val]) => fieldKeys.has(k) && val.trim()).map(([k, val]) => [k, val.trim()]));
    if (Object.keys(custom).length) stmts.push(db.prepare('UPDATE subscribers SET custom = json_patch(custom, ?), updated_at = ? WHERE id = ?').bind(JSON.stringify(custom), t, sid));
    if (opts.directoryId) stmts.push(db.prepare('INSERT OR IGNORE INTO email_directory_members (directory_id, subscriber_id, added_at, import_id) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM email_directories WHERE id = ? AND brand = ?)').bind(opts.directoryId, sid, t, id, opts.directoryId, imp!.brand));
    if (opts.tag) stmts.push(db.prepare(`INSERT OR IGNORE INTO email_subscriber_tags (tag_id, subscriber_id, added_at) SELECT id, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM email_tags WHERE brand = ? AND name = ?`).bind(sid, imp!.brand, opts.tag));
    const chk = r.checks.get(em);
    if (chk && chk.status !== 'Unchecked') stmts.push(db.prepare('UPDATE subscribers SET email_status = ?, email_check_note = ?, email_checked_at = ? WHERE id = ?').bind(chk.status, chk.note, t, sid));
  };
  if (opts.tag) stmts.push(db.prepare('INSERT OR IGNORE INTO email_tags (id, brand, name, created_at) VALUES (?, ?, ?, ?)').bind(newId(), imp!.brand, opts.tag, t));
  for (const x of r.existing) { fill(x.sub.id, x.sub, x.r); extras(x.sub.id, x.em, x.r); }
  for (const x of r.add) {
    const sid = x.sub?.id ?? newId();
    if (!x.sub) stmts.push(db.prepare(`INSERT INTO subscribers (id, email, ${PERSON_COLS}, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (email) DO NOTHING`)
      .bind(sid, x.em, ...personValues({ ...x.r, country: x.r.country || 'CA' }), me, t, t));
    else fill(sid, x.sub, x.r);
    stmts.push(...consentStatements(db, { subscriberId: sid, brand: imp!.brand, actorId: me, source: 'import', change: 'subscribed' }, {
      basis, consentDate: x.date, method: 'import', notes: (x.r.consentSource || imp!.consent_source).slice(0, 300), importId: id,
      sourceUrl: x.sourceUrl, relevanceNote: opts.relevanceNote, noSolicitationChecked: opts.noSolicitationChecked,
    }));
    extras(sid, x.em, x.r);
  }
  const kept = (JSON.parse(imp!.errors) as Problem[]).concat(r.problems).slice(0, 500);
  // Recording the chunk number in the same transaction makes a retried chunk a no-op.
  stmts.push(db.prepare('UPDATE subscriber_imports SET added = added + ?, existing = existing + ?, skipped = skipped + ?, errors = ?, chunks = json_insert(chunks, \'$[#]\', ?) WHERE id = ? AND NOT EXISTS (SELECT 1 FROM json_each(chunks) WHERE value = ?)')
    .bind(r.add.length, r.existing.length, r.problems.length, JSON.stringify(kept), v.index, id, v.index));
  await db.batch(stmts);
  return c.json({ added: r.add.length, existing: r.existing.length, skipped: r.problems.length, errors: r.problems.slice(0, 50) });
});

email.post('/imports/:id/complete', async c => {
  requireAdmin(c);
  const db = c.env.DB, id = c.req.param('id');
  const imp = await db.prepare('SELECT * FROM subscriber_imports WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!imp) fail(404, 'Import not found.');
  await requireBrand(c, String(imp!.brand));
  await db.prepare("UPDATE subscriber_imports SET status = 'Complete', completed_at = ? WHERE id = ? AND status = 'Open'").bind(nowIso(), id).run();
  await audit(c, 'Imported email subscribers', `${imp!.brand}: ${imp!.added} added, ${imp!.existing} already there, ${imp!.skipped} skipped`);
  const row = await db.prepare('SELECT * FROM subscriber_imports WHERE id = ?').bind(id).first<Record<string, unknown>>();
  return c.json({ import: { ...toApi<Record<string, unknown>>(row), errors: JSON.parse(String(row!.errors)) } });
});
