import { Hono, type Context } from 'hono';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { requireAdmin, requireFirm } from '../policy';
import { audit, body, businessDate, fail, newId, nowIso, reqText, rowsToApi } from '../util';
import { consentStatements, loadBrands } from '../email/consent';
import { nyDate } from '../../shared/time';

/**
 * Website enquiries into the PNC tracker.
 *
 * - POST /hooks/web-intake/:token  (public) the firm website's contact form posts here; each submission becomes a New PNC.
 *   Works with Elementor Pro's Webhook action in simple mode (field labels as keys) and advanced mode (fields[id][value]),
 *   and with plain form or JSON posts from other form tools. The secret is in the link because Elementor can't send headers.
 * - /api/web-intake/links  (administrators with JD Law access) create, list and switch off links. The full link is shown once.
 *
 * Nothing from a submission is ever logged or echoed back in an error.
 */
export const webIntakeHooks = new Hono<AppEnv>();
export const webIntake = new Hono<AppEnv>();

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const MAX_BODY = 64 * 1024;
const PER_HOUR = 60;

/** The website's "Type of matter" choices, mapped onto Momentum case types. Anything else becomes Other. */
const MATTER_MAP: [RegExp, string][] = [
  [/property\s+insurance/i, 'Property insurance claim'],
  [/personal\s+injury/i, 'Personal injury'],
  [/private\s+lending|lending/i, 'Cross-border private lending'],
  [/motor\s+vehicle|car\s+accident/i, 'Motor vehicle accident'],
  [/slip|fall/i, 'Slip and fall'],
  [/disability/i, 'Long-term disability'],
];
/** "Where did you hear about us?" onto the PNC Source choices. */
const SOURCE_MAP: [RegExp, string][] = [
  [/google|search/i, 'Google'],
  [/referr|existing|former client/i, 'Referral'],
  [/linkedin|instagram|facebook|social|tiktok|youtube/i, 'Social'],
  [/podcast/i, 'Podcast'],
  [/conference|event/i, 'Event'],
];

type Form = { byId: Map<string, string>; byLabel: Map<string, string> };

/** Reads the submission into field-id and field-label maps, whatever shape the form tool sent. */
export function readSubmission(raw: string, type: string): Form {
  const byId = new Map<string, string>(), byLabel = new Map<string, string>();
  const entries: [string, unknown][] = [];
  if (type.includes('json') || /^\s*[{[]/.test(raw)) {
    let j: unknown;
    try { j = JSON.parse(raw); } catch { j = {}; }
    const walk = (o: unknown, prefix: string) => {
      if (o && typeof o === 'object') for (const [k, v] of Object.entries(o as Record<string, unknown>)) walk(v, prefix ? `${prefix}[${k}]` : k);
      else entries.push([prefix, o]);
    };
    walk(j, '');
  } else for (const [k, v] of new URLSearchParams(raw)) entries.push([k, v]);

  const titles = new Map<string, string>();
  for (const [k, v] of entries) {
    const val = v == null ? '' : String(v);
    const adv = /^fields\[([^\]]+)\]\[(value|title|raw_value)\]$/.exec(k);
    if (adv) {
      if (adv[2] === 'title') titles.set(adv[1], val);
      else if (adv[2] === 'value' || !byId.has(adv[1])) byId.set(adv[1], val);
    } else if (!/^(form|meta)\[/.test(k)) {
      byLabel.set(k.trim().toLowerCase(), val);
      const plain = /^(?:form_fields|fields)\[([^\]]+)\]$/.exec(k);
      if (plain) byId.set(plain[1], val); else byId.set(k, val);
    }
  }
  for (const [id, title] of titles) if (byId.has(id)) byLabel.set(title.trim().toLowerCase(), byId.get(id)!);
  return { byId, byLabel };
}

function pick(f: Form, ids: string[], label: RegExp, max: number) {
  for (const id of ids) { const v = f.byId.get(id); if (v?.trim()) return clean(v, max); }
  for (const [l, v] of f.byLabel) if (label.test(l) && v.trim()) return clean(v, max);
  return '';
}
const clean = (s: string, max: number) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
/** A Momentum case type for what a caller or form said the matter is (Other when unclear). */
export const caseTypeFor = (s: string) => mapOne(MATTER_MAP, s, 'Other');
const mapOne = (map: [RegExp, string][], s: string, dflt: string) => (s ? map.find(([re]) => re.test(s))?.[1] ?? dflt : dflt);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Turns a website submission into the PNC fields. Exported for tests. */
/** Whether the person ticked an "email me" box on the form. Unticked boxes are usually not sent at all. */
export function emailOptIn(f: Form) {
  const v = pick(f, ['emailConsentJD', 'email_consent', 'subscribe', 'newsletter'], /newsletter|subscribe|email updates|send me|marketing|consent to (receive|email)/, 200);
  return !!v && !/^(no|false|0|off|unchecked)$/i.test(v);
}

export function toPnc(f: Form) {
  const name = pick(f, ['nameJD', 'name', 'full_name'], /^(full )?name$|your name/, 160);
  const emailRaw = pick(f, ['emailJD', 'email'], /e-?mail/, 200);
  const phone = pick(f, ['phoneNumberJD', 'phone'], /phone|tel/, 80);
  const company = pick(f, ['companyJD', 'company'], /company|organi[sz]ation/, 200);
  const location = pick(f, ['locationJD', 'location'], /location|province|state|city/, 120);
  const matter = pick(f, ['typeOfMatterJD', 'matter'], /type of matter|matter type/, 120);
  const overview = pick(f, ['descJD', 'message'], /overview|message|description|details/, 3000);
  const heard = pick(f, ['field_0d76872'], /hear about/, 120);
  const page = pick(f, [], /^page url$/, 300);
  const email = EMAIL.test(emailRaw) ? emailRaw : '';
  const details = [
    'From the website contact form',
    matter && `Type of matter: ${matter}`,
    company && `Company: ${company}`,
    location && `Location: ${location}`,
    heard && `Where they heard about us: ${heard}`,
    emailRaw && !email && `Email as entered: ${emailRaw}`,
    page && `Page: ${page}`,
  ].filter(Boolean).join('\n');
  const summary = (overview ? `${overview}\n\n${details}` : details).slice(0, 4000);
  const today = businessDate();
  return {
    name, email, phone,
    caseType: mapOne(MATTER_MAP, matter, 'Other'),
    data: {
      source: heard ? mapOne(SOURCE_MAP, heard, 'Other') : 'Website', referrer: heard,
      firstContact: today, contactMethod: 'Website form', contactMethodOther: '', intakeStaffId: null,
      jurisdiction: location, lendingCompany: /lending/i.test(matter) ? company : '', summary,
    },
  };
}

webIntakeHooks.post('/hooks/web-intake/:token', async c => {
  const token = c.req.param('token');
  if (!/^[A-Za-z0-9_-]{30,100}$/.test(token)) return c.json({ error: 'Not found.' }, 404);
  const db = c.env.DB;
  const link = await db.prepare('SELECT id, name, email_brand, email_mode, email_wording FROM intake_links WHERE token_hash = ? AND active = 1').bind(hash(token)).first<LinkRow>();
  if (!link) return c.json({ error: 'Not found.' }, 404);
  const len = Number(c.req.header('content-length') || 0);
  if (len > MAX_BODY) return c.json({ error: 'Too large.' }, 413);
  const raw = await c.req.text();
  if (raw.length > MAX_BODY) return c.json({ error: 'Too large.' }, 413);

  const form = readSubmission(raw, c.req.header('content-type') || '');
  const p = toPnc(form);
  // Elementor sends a test post when the webhook is first saved; answer it without adding anything.
  if (!p.name && !p.email && !p.phone) return c.json({ ok: true, ignored: true });
  if (!p.name) return c.json({ error: 'A name is required.' }, 400);

  const t = nowIso();
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  const recent = await db.prepare('SELECT COUNT(*) AS n FROM pncs WHERE web_link_id = ? AND created_at > ?').bind(link.id, hourAgo).first<number>('n');
  if ((recent ?? 0) >= PER_HOUR) { console.warn(`Website enquiry refused: more than ${PER_HOUR} in an hour on link ${link.id}`); return c.json({ error: 'Too many submissions. Try again later.' }, 429); }
  // The same person sending the same form twice in a few minutes (a double click or a resend) is kept once.
  const dupSince = new Date(Date.now() - 15 * 60_000).toISOString();
  const dup = await db.prepare("SELECT id FROM pncs WHERE web_link_id = ? AND created_at > ? AND name = ? AND email = ? AND phone = ? AND json_extract(data, '$.summary') = ?")
    .bind(link.id, dupSince, p.name, p.email, p.phone, p.data.summary).first<string>('id');
  if (dup) return c.json({ ok: true, duplicate: true });

  const id = newId();
  await db.batch([
    db.prepare(`INSERT INTO pncs (id, name, email, phone, status, urgency, case_type, assigned_staff_id, next_action, follow_up, data, created_by, created_at, updated_at, web_link_id)
      VALUES (?, ?, ?, ?, 'New', 'Normal', ?, NULL, 'Respond to website enquiry', ?, ?, NULL, ?, ?, ?)`)
      .bind(id, p.name, p.email, p.phone, p.caseType, p.data.firstContact, JSON.stringify(p.data), t, t, link.id),
    db.prepare('UPDATE intake_links SET uses = uses + 1, last_used_at = ? WHERE id = ?').bind(t, link.id),
    db.prepare("INSERT INTO audit (id, at, actor_id, action, entity, scope) VALUES (?, ?, NULL, 'Website enquiry added as PNC', ?, 'firm')").bind(newId(), t, `${p.name} (via ${link.name})`.slice(0, 300)),
  ]);
  await addToEmailList(db, link, p, emailOptIn(form), c.req.header('x-forwarded-for')?.split(',').pop()?.trim() ?? '', c.req.header('user-agent') ?? '').catch(e => console.error('Website enquiry: adding to the email list failed', e));
  return c.json({ ok: true });
});

type LinkRow = { id: string; name: string; email_brand: string; email_mode: 'off' | 'checkbox' | 'inquiry'; email_wording: string };

/**
 * Adds a website enquirer to the link's email list, if the link is set to:
 * - checkbox: only people who ticked the box, with express consent and the box's wording as evidence;
 * - inquiry: everyone who enquired, with implied consent for 6 months (CASL inquiry), unless they ticked the box.
 * Never resubscribes someone who unsubscribed unless they ticked the box, and never replaces express consent with implied.
 */
export async function addToEmailList(db: D1Database, link: LinkRow, p: { name: string; email: string; data: { firstContact: string } }, ticked: boolean, ip: string, ua: string) {
  if (link.email_mode === 'off' || !link.email_brand || !p.email) return '';
  if (link.email_mode === 'checkbox' && !ticked) return '';
  const brand = (await loadBrands(db)).find(b => b.id === link.email_brand);
  if (!brand || brand.status === 'Retired') return '';
  const email = p.email.toLowerCase(), t = nowIso();
  if (await db.prepare("SELECT 1 FROM suppressions WHERE email = ? AND brand IN ('', ?)").bind(email, brand.id).first()) return '';
  const [first, ...rest] = p.name.split(/\s+/);
  await db.prepare(`INSERT INTO subscribers (id, email, first_name, last_name, country, created_at, updated_at) VALUES (lower(hex(randomblob(16))), ?, ?, ?, 'CA', ?, ?) ON CONFLICT (email) DO NOTHING`)
    .bind(email, first ?? '', rest.join(' '), t, t).run();
  const sid = (await db.prepare('SELECT id FROM subscribers WHERE email = ?').bind(email).first<{ id: string }>())!.id;
  const cur = await db.prepare('SELECT status, consent_type FROM subscriptions WHERE subscriber_id = ? AND brand = ?').bind(sid, brand.id).first<{ status: string; consent_type: string }>();
  if (!ticked && (cur?.status === 'Unsubscribed' || cur?.consent_type === 'Express')) return '';
  const change = cur?.status === 'Unsubscribed' ? 'resubscribed' : cur ? 'basis_changed' : 'subscribed';
  await db.batch(consentStatements(db, { subscriberId: sid, brand: brand.id, actorId: null, source: 'website_enquiry', change, fromValue: cur?.status ?? '' }, ticked
    ? { basis: 'express_written', consentDate: nyDate(), method: 'website_enquiry_form', requestWording: link.email_wording, ip, userAgent: ua, notes: `Ticked the email box on the website enquiry form (${link.name})` }
    : { basis: 'implied_ebr_inquiry', consentDate: p.data.firstContact, method: 'website_enquiry_form', ip, userAgent: ua, notes: `Enquired through the website form (${link.name})` }));
  return sid;
}

/* ---------------- Managing the links (administrators with JD Law access) ---------------- */
webIntake.use('*', async (c, next) => { requireFirm(c); await next(); });

/** The address the website posts to; built from this server's own origin. */
const hookUrl = (c: Context<AppEnv>, token: string) => `${new URL(c.req.url).origin}/hooks/web-intake/${token}`;

webIntake.get('/links', async c => {
  requireAdmin(c);
  const { results } = await c.env.DB.prepare(`SELECT l.id, l.name, l.active, l.uses, l.email_brand, l.email_mode, l.email_wording, l.last_used_at, l.created_at, l.revoked_at, cm.name AS created_by_name, rm.name AS revoked_by_name
    FROM intake_links l LEFT JOIN members cm ON cm.id = l.created_by LEFT JOIN members rm ON rm.id = l.revoked_by ORDER BY l.active DESC, l.created_at DESC`).all();
  const emailBrands = (await loadBrands(c.env.DB)).filter(b => b.status !== 'Retired').map(b => ({ id: b.id, name: b.name }));
  return c.json({ links: rowsToApi(results).map(l => ({ ...l, active: !!(l as { active: number }).active })), emailBrands });
});

webIntake.post('/links', async c => {
  const m = requireAdmin(c);
  const v = await body(c, z.object({ name: reqText(120) }));
  const token = randomBytes(32).toString('base64url');
  const id = newId();
  await c.env.DB.prepare('INSERT INTO intake_links (id, name, token_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, v.name, hash(token), m.id, nowIso()).run();
  await audit(c, 'Created website form link', v.name, 'firm');
  return c.json({ id, url: hookUrl(c, token) }, 201);
});

webIntake.put('/links/:id/email', async c => {
  requireAdmin(c);
  const v = await body(c, z.object({ emailBrand: z.string().max(64), emailMode: z.enum(['off', 'checkbox', 'inquiry']), emailWording: z.string().trim().max(1000).default('') }));
  const db = c.env.DB, id = c.req.param('id');
  const l = await db.prepare('SELECT name FROM intake_links WHERE id = ?').bind(id).first<{ name: string }>();
  if (!l) fail(404, 'Link not found.');
  if (v.emailMode !== 'off') {
    if (!(await loadBrands(db)).some(b => b.id === v.emailBrand)) fail(400, 'Choose the email list.');
    if (v.emailMode === 'checkbox' && v.emailWording.length < 20) fail(400, 'Paste the exact wording next to the box on the website (it is kept as evidence).');
  }
  await db.prepare('UPDATE intake_links SET email_brand = ?, email_mode = ?, email_wording = ? WHERE id = ?').bind(v.emailMode === 'off' ? '' : v.emailBrand, v.emailMode, v.emailWording, id).run();
  await audit(c, 'Changed website form email list setting', `${l!.name}: ${v.emailMode}`, 'firm');
  return c.json({ ok: true });
});

webIntake.post('/links/:id/revoke', async c => {
  const m = requireAdmin(c);
  const db = c.env.DB, id = c.req.param('id');
  const l = await db.prepare('SELECT name, active FROM intake_links WHERE id = ?').bind(id).first<{ name: string; active: number }>();
  if (!l) fail(404, 'Link not found.');
  if (!l!.active) return c.json({ ok: true });
  await db.prepare('UPDATE intake_links SET active = 0, revoked_by = ?, revoked_at = ? WHERE id = ?').bind(m.id, nowIso(), id).run();
  await audit(c, 'Switched off website form link', l!.name, 'firm');
  return c.json({ ok: true });
});
