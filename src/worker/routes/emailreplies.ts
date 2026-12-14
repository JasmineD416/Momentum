import { createHash, randomBytes } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { addDays, nyDate } from '../../shared/time';
import { canUseBrand, loadBrands, requireBrand, unsubscribe, type BrandRow } from '../email/consent';
import { allow } from '../email/ratelimit';
import type { AppEnv } from '../env';
import { hasFirm, isAdmin, requireAdmin, requireDivision } from '../policy';
import { audit, body, fail, newId, nowIso, rowsToApi, text } from '../util';
import { readSubmission } from './webintake';
import { canReview, canSend } from './email';

/**
 * Replies to marketing email (Phase 3). Each brand's reply-to mailbox forwards a copy to Momentum's reply link, which
 * files it against the brand, the contact and the mailing they replied to. Staff can also log a reply by hand.
 * A PNC or marketing contact is made only when someone clicks for it, and copies only the name, email and message.
 */
export const emailReplyHooks = new Hono<AppEnv>();
export const emailReplies = new Hono<AppEnv>();

const hash = (t: string) => createHash('sha256').update(t).digest('hex');
const MAX_BODY = 256 * 1024;
const EMAIL = /[^\s<>"',;]+@[^\s<>"',;]+\.[^\s<>"',;]+/;

/** "Name <a@b.ca>" → name and lower-case address. */
export function parseAddress(s: string) {
  const email = (EMAIL.exec(s)?.[0] ?? '').toLowerCase();
  const name = s.replace(/<[^>]*>/, '').replace(EMAIL, '').replace(/["']/g, '').trim();
  return { email, name: name.slice(0, 160) };
}
const htmlToText = (h: string) => h.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\n{3,}/g, '\n\n').trim();
const clean = (s: string, max: number) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

/** What kind of reply this is, from the subject and the first lines. */
export function replyKind(subject: string, text: string): 'Reply' | 'Unsubscribe request' | 'Out of office' {
  if (/\b(out of (the )?office|automatic reply|auto-?reply|autoreply|away from (the )?office|on vacation|on leave)\b/i.test(subject)) return 'Out of office';
  const head = `${subject}\n${text.slice(0, 400)}`;
  if (/\b(unsubscribe|remove me|take me off|stop (emailing|sending)|no more emails|opt[ -]?out)\b/i.test(head)) return 'Unsubscribe request';
  return 'Reply';
}

/** Files one reply. Returns the reply id, or '' when it isn't for any brand. */
export async function fileReply(db: D1Database, x: { to: string[]; from: string; subject: string; text: string; messageId: string; source: string; brand?: string; createdBy?: string | null }) {
  const brands = await loadBrands(db);
  let brand = x.brand ?? '';
  if (!brand) {
    const { results } = await db.prepare('SELECT brand, lower(reply_to) AS reply_to, lower(from_email) AS from_email FROM email_senders').all<{ brand: string; reply_to: string; from_email: string }>();
    const tos = x.to.map(t => t.toLowerCase());
    brand = results.find(r => (r.reply_to && tos.includes(r.reply_to)) || tos.includes(r.from_email))?.brand ?? '';
  }
  if (!brand || !brands.some(b => b.id === brand)) return '';
  const from = parseAddress(x.from);
  if (!from.email) return '';
  const sub = await db.prepare('SELECT id FROM subscribers WHERE email = ?').bind(from.email).first<{ id: string }>();
  // The mailing they most likely replied to: the latest one this brand sent them in the last 60 days.
  const mailing = sub ? await db.prepare(`SELECT r.mailing_id FROM mailing_recipients r JOIN mailings m ON m.id = r.mailing_id WHERE r.subscriber_id = ? AND m.brand = ? AND r.status = 'Sent' AND r.sent_at > ?
    ORDER BY r.sent_at DESC LIMIT 1`).bind(sub.id, brand, new Date(Date.now() - 60 * 86400_000).toISOString()).first<{ mailing_id: string }>() : null;
  const id = newId(), subject = clean(x.subject, 300), body = clean(x.text, 20_000);
  const r = await db.prepare(`INSERT OR IGNORE INTO email_replies (id, brand, subscriber_id, mailing_id, from_email, from_name, subject, body, message_id, kind, source, created_by, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, brand, sub?.id ?? null, mailing?.mailing_id ?? null, from.email, from.name, subject, body, clean(x.messageId, 300), replyKind(subject, body), x.source, x.createdBy ?? null, nowIso()).run();
  return r.meta.changes ? id : 'duplicate';
}

/* ---------------- The forwarding hook (public, secret link) ---------------- */
emailReplyHooks.post('/hooks/email-reply/:token', async c => {
  const token = c.req.param('token');
  if (!/^[A-Za-z0-9_-]{30,100}$/.test(token)) return c.json({ error: 'Not found.' }, 404);
  const db = c.env.DB;
  const link = await db.prepare('SELECT id FROM email_inbound_links WHERE token_hash = ? AND active = 1').bind(hash(token)).first<{ id: string }>();
  if (!link) return c.json({ error: 'Not found.' }, 404);
  if (!allow(`reply:${link.id}`, 600, 3600_000)) return c.json({ error: 'Too many messages. Try again later.' }, 429);
  if (Number(c.req.header('content-length') || 0) > MAX_BODY) return c.json({ error: 'Too large.' }, 413);
  const raw = await c.req.text();
  if (raw.length > MAX_BODY) return c.json({ error: 'Too large.' }, 413);
  // Works with JSON or form posts from the common forwarding services (Mailgun, Postmark, SendGrid, Zapier, Power Automate).
  const f = readSubmission(raw, c.req.header('content-type') || '');
  const get = (...keys: string[]) => { for (const k of keys) { const v = f.byLabel.get(k.toLowerCase()); if (v?.trim()) return v; } return ''; };
  const plain = get('stripped-text', 'body-plain', 'text', 'textbody', 'plain', 'body');
  const html = get('body-html', 'html', 'htmlbody');
  const id = await fileReply(db, {
    to: get('recipient', 'to', 'originalrecipient', 'x-original-to', 'envelope[to]').split(/[,;]/).map(s => parseAddress(s).email).filter(Boolean),
    from: get('from', 'sender', 'from_email', 'envelope[from]'), subject: get('subject'), text: plain || htmlToText(html),
    messageId: get('message-id', 'messageid', 'message_id', 'messageId'), source: 'forwarded',
  });
  await db.prepare('UPDATE email_inbound_links SET uses = uses + 1, last_used_at = ? WHERE id = ?').bind(nowIso(), link.id).run();
  return c.json({ ok: true, filed: !!id && id !== 'duplicate' });
});

/* ---------------- Staff ---------------- */
emailReplies.use('*', async (c, next) => { requireDivision(c, 'marketing'); await next(); });

async function loadReply(c: Context<AppEnv>, id: string) {
  const r = await c.env.DB.prepare('SELECT * FROM email_replies WHERE id = ?').bind(id).first<Record<string, unknown>>();
  const brand = r ? (await loadBrands(c.env.DB)).find(b => b.id === r.brand) : undefined;
  if (!r || !brand || !canUseBrand(c.get('member'), brand)) fail(404, 'Reply not found.');
  return { r: r!, brand: brand! };
}

emailReplies.get('/replies', async c => {
  const m = c.get('member'), db = c.env.DB;
  const brands = (await loadBrands(db)).filter(b => canUseBrand(m, b) && (!c.req.query('brand') || b.id === c.req.query('brand')));
  if (!brands.length) return c.json({ replies: [], counts: {} });
  const status = c.req.query('status') === 'Handled' ? 'Handled' : 'New';
  const ids = brands.map(b => b.id), qs = ids.map(() => '?').join(',');
  const [list, counts] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT r.*, ml.name AS mailing_name, h.name AS handled_by_name, s.first_name, s.last_name,
        (SELECT status FROM subscriptions x WHERE x.subscriber_id = r.subscriber_id AND x.brand = r.brand) AS list_status
      FROM email_replies r LEFT JOIN mailings ml ON ml.id = r.mailing_id LEFT JOIN members h ON h.id = r.handled_by LEFT JOIN subscribers s ON s.id = r.subscriber_id
      WHERE r.brand IN (${qs}) AND r.status = ? ORDER BY r.received_at DESC LIMIT 200`).bind(...ids, status),
    db.prepare(`SELECT brand, COUNT(*) AS n FROM email_replies WHERE brand IN (${qs}) AND status = 'New' GROUP BY brand`).bind(...ids),
  ]);
  return c.json({ replies: rowsToApi(list.results), counts: Object.fromEntries(counts.results.map(x => [String(x.brand), Number(x.n)])), canPnc: hasFirm(m) });
});

emailReplies.post('/replies', async c => {
  const v = await body(c, z.object({ brand: z.string(), from: z.string().trim().email('must be an email address').max(200), fromName: text(160), subject: text(300), body: z.string().trim().min(1, 'is required').max(20_000) }));
  const b = await requireBrand(c, v.brand);
  const id = await fileReply(c.env.DB, { to: [], brand: b.id, from: v.fromName ? `${v.fromName} <${v.from}>` : v.from, subject: v.subject, text: v.body, messageId: '', source: 'logged by staff', createdBy: c.get('member').id });
  if (!id) fail(400, 'That address couldn’t be read.');
  await audit(c, 'Logged an email reply', `${b.name}: ${v.from}`);
  return c.json({ id }, 201);
});

emailReplies.post('/replies/:id/:action{handled|reopen}', async c => {
  const { r } = await loadReply(c, c.req.param('id'));
  const done = c.req.param('action') === 'handled';
  await c.env.DB.prepare('UPDATE email_replies SET status = ?, handled_by = ?, handled_at = ? WHERE id = ?').bind(done ? 'Handled' : 'New', done ? c.get('member').id : null, done ? nowIso() : null, r.id).run();
  return c.json({ ok: true });
});

/** They asked by email to stop: unsubscribe them from this brand, recorded as a staff action. */
emailReplies.post('/replies/:id/unsubscribe', async c => {
  const { r, brand } = await loadReply(c, c.req.param('id'));
  if (!r.subscriber_id) fail(409, 'This address isn’t on the list.');
  await unsubscribe(c.env, { subscriberId: String(r.subscriber_id), brand: brand.id, mailingId: (r.mailing_id as string) || undefined, label: 'Asked by email reply', source: 'staff', actorId: c.get('member').id });
  await c.env.DB.prepare("UPDATE email_replies SET status = 'Handled', handled_by = ?, handled_at = ? WHERE id = ?").bind(c.get('member').id, nowIso(), r.id).run();
  await audit(c, 'Unsubscribed from an email reply', `${brand.name}: ${r.from_email}`);
  return c.json({ ok: true });
});

/** JD Law only: a new PNC with the name, email and message. Needs JD Law access. */
emailReplies.post('/replies/:id/pnc', async c => {
  const { r, brand } = await loadReply(c, c.req.param('id'));
  const m = c.get('member');
  if (brand.id !== 'jdco') fail(409, 'PNCs are only for replies to the law firm.');
  if (!hasFirm(m)) fail(403, 'You need JD Law access to add a PNC.');
  if (r.pnc_id) fail(409, 'A PNC was already made from this reply.');
  const db = c.env.DB, t = nowIso(), id = newId(), today = nyDate();
  const name = String(r.from_name || '').trim() || String(r.from_email);
  const summary = `Replied to a JD Law email${r.subject ? ` (“${r.subject}”)` : ''}:\n\n${String(r.body).slice(0, 3500)}`;
  const data = { source: 'Email', referrer: '', firstContact: today, contactMethod: 'Email', contactMethodOther: '', intakeStaffId: m.id, jurisdiction: '', lendingCompany: '', summary };
  await db.batch([
    db.prepare(`INSERT INTO pncs (id, name, email, phone, status, urgency, case_type, assigned_staff_id, next_action, follow_up, data, created_by, created_at, updated_at)
      VALUES (?, ?, ?, '', 'New', 'Normal', 'Other', NULL, 'Respond to their email', ?, ?, ?, ?, ?)`).bind(id, name, r.from_email, today, JSON.stringify(data), m.id, t, t),
    db.prepare("UPDATE email_replies SET pnc_id = ?, status = 'Handled', handled_by = ?, handled_at = ? WHERE id = ?").bind(id, m.id, t, r.id),
  ]);
  await audit(c, 'Added PNC from an email reply', name, 'firm');
  return c.json({ id }, 201);
});

/** Other brands: a marketing contact (or the existing one with this email) with a follow-up. */
emailReplies.post('/replies/:id/contact', async c => {
  const { r, brand } = await loadReply(c, c.req.param('id'));
  if (r.mk_contact_id) fail(409, 'A marketing contact is already linked.');
  const db = c.env.DB, m = c.get('member'), t = nowIso();
  let id = (await db.prepare("SELECT id FROM mk_contacts WHERE email = ? COLLATE NOCASE AND status = 'Active' LIMIT 1").bind(r.from_email).first<{ id: string }>())?.id;
  const existing = !!id;
  if (!id) {
    id = newId();
    await db.prepare(`INSERT INTO mk_contacts (id, name, email, brands, owner_id, source, next_action, follow_up, notes, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'Email reply', 'Reply to their email', ?, ?, ?, ?, ?)`)
      .bind(id, String(r.from_name || '').trim() || String(r.from_email), r.from_email, JSON.stringify(brand.campaignBrand ? [brand.campaignBrand] : []), m.id, addDays(nyDate(), 1),
        `Replied to ${brand.name}${r.subject ? ` (“${r.subject}”)` : ''}:\n${String(r.body).slice(0, 1500)}`, m.id, t, t).run();
  }
  await db.prepare("UPDATE email_replies SET mk_contact_id = ?, status = 'Handled', handled_by = ?, handled_at = ? WHERE id = ?").bind(id, m.id, t, r.id).run();
  await audit(c, existing ? 'Linked an email reply to a marketing contact' : 'Added marketing contact from an email reply', String(r.from_email));
  return c.json({ id, existing }, existing ? 200 : 201);
});

/* ---------------- Reply links (administrators) ---------------- */
const hookUrl = (c: Context<AppEnv>, token: string) => `${(c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin).replace(/\/$/, '')}/hooks/email-reply/${token}`;
emailReplies.get('/reply-links', async c => {
  requireAdmin(c);
  const { results } = await c.env.DB.prepare(`SELECT l.id, l.name, l.active, l.uses, l.last_used_at, l.created_at, l.revoked_at, m.name AS created_by_name FROM email_inbound_links l
    LEFT JOIN members m ON m.id = l.created_by ORDER BY l.active DESC, l.created_at DESC`).all();
  return c.json({ links: rowsToApi(results).map(l => ({ ...l, active: !!(l as { active: number }).active })) });
});
emailReplies.post('/reply-links', async c => {
  const m = requireAdmin(c);
  const v = await body(c, z.object({ name: z.string().trim().min(1, 'is required').max(120) }));
  const token = randomBytes(32).toString('base64url'), id = newId();
  await c.env.DB.prepare('INSERT INTO email_inbound_links (id, name, token_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, v.name, hash(token), m.id, nowIso()).run();
  await audit(c, 'Created email reply link', v.name);
  return c.json({ id, url: hookUrl(c, token) }, 201);
});
emailReplies.post('/reply-links/:id/revoke', async c => {
  const m = requireAdmin(c);
  const r = await c.env.DB.prepare('UPDATE email_inbound_links SET active = 0, revoked_by = ?, revoked_at = ? WHERE id = ? AND active = 1').bind(m.id, nowIso(), c.req.param('id')).run();
  if (r.meta.changes) await audit(c, 'Switched off email reply link', c.req.param('id'));
  return c.json({ ok: true });
});

/* ---------------- Attention centre ---------------- */
type Alert = { key: string; kind: string; title: string; detail: string; date: string; link: string };
/** New replies, consent about to end, and paused automations, for people who review or send the brand's email. */
export async function emailAlerts(c: Context<AppEnv>): Promise<Alert[]> {
  const m = c.get('member'), db = c.env.DB, today = nyDate(), month = today.slice(0, 7);
  const sender = isAdmin(m) || (await canSend(c));
  const brands: BrandRow[] = [];
  for (const b of await loadBrands(db)) if (b.status !== 'Retired' && canUseBrand(m, b) && (sender || (await canReview(c, b)))) brands.push(b);
  if (!brands.length) return [];
  const ids = brands.map(b => b.id), qs = ids.map(() => '?').join(','), name = (id: string) => brands.find(b => b.id === id)?.name ?? id;
  const [replies, ending, recheck, paused] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT brand, COUNT(*) AS n, MAX(received_at) AS latest FROM email_replies WHERE brand IN (${qs}) AND status = 'New' AND kind <> 'Out of office' GROUP BY brand`).bind(...ids),
    db.prepare(`SELECT brand, COUNT(*) AS n, MIN(implied_until) AS first FROM subscriptions WHERE brand IN (${qs}) AND status = 'Subscribed' AND consent_type = 'Implied'
      AND implied_until BETWEEN ? AND ? GROUP BY brand`).bind(...ids, today, addDays(today, 30)),
    db.prepare(`SELECT brand, COUNT(*) AS n FROM subscriptions WHERE brand IN (${qs}) AND status = 'Subscribed' AND consent_basis IN ('implied_published', 'implied_disclosed')
      AND consent_review = 'Approved' AND COALESCE(reviewed_at, consent_date) < ? GROUP BY brand`).bind(...ids, addDays(today, -365)),
    db.prepare(`SELECT id, brand, name, pause_reason, updated_at FROM email_automations WHERE brand IN (${qs}) AND status = 'Paused' AND pause_reason LIKE 'Paused automatically%'`).bind(...ids),
  ]);
  const out: Alert[] = [];
  for (const r of replies.results) out.push({ key: `email-replies:${r.brand}:${r.latest}`, kind: 'Email replies', title: `${r.n} new ${Number(r.n) === 1 ? 'reply' : 'replies'} to ${name(String(r.brand))}`, detail: 'Read and handle them', date: String(r.latest).slice(0, 10), link: 'email-replies' });
  for (const r of ending.results) out.push({ key: `email-expiring:${r.brand}:${month}`, kind: 'Email consent ending', title: `${name(String(r.brand))}: implied consent ends for ${r.n} ${Number(r.n) === 1 ? 'contact' : 'contacts'} within 30 days`, detail: 'Ask them to opt in (express consent) before it ends, or they drop off the list', date: String(r.first), link: `email-list/${r.brand}` });
  for (const r of recheck.results) out.push({ key: `email-recheck:${r.brand}:${month}`, kind: 'Email consent re-check', title: `${name(String(r.brand))}: ${r.n} published or disclosed ${Number(r.n) === 1 ? 'address needs' : 'addresses need'} checking again`, detail: 'Approved over a year ago; confirm the address is still published and relevant', date: today, link: 'email-review' });
  for (const r of paused.results) out.push({ key: `email-auto-paused:${r.id}:${r.updated_at}`, kind: 'Automation paused', title: String(r.name), detail: String(r.pause_reason).slice(0, 160), date: String(r.updated_at).slice(0, 10), link: `email-automation/${r.id}` });
  return out;
}
