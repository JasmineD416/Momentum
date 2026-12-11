import { createHash } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { FIELD_KEY } from '../../shared/email';
import { nyDate } from '../../shared/time';
import { canUseBrand, loadBrands, requireBrand } from '../email/consent';
import { readImage } from '../email/images';
import { brandBreaker, feedMetrics } from '../email/platform';
import type { AppEnv } from '../env';
import { isAdmin, requireAdmin, requireDivision } from '../policy';
import { assertUpdated, audit, body, fail, httpsUrl, newId, nowIso, rev, rowsToApi, text, toApi } from '../util';

/**
 * Email campaigns, Phase 2: custom fields, the image library (uploads and Canva exports), sign-up forms,
 * the calendar across brands and analytics. Same access as the lists: Marketing plus the brand's division.
 */
export const emailPlatform = new Hono<AppEnv>();
emailPlatform.use('*', async (c, next) => { requireDivision(c, 'marketing'); await next(); });

const publicBase = (c: Context<AppEnv>) => (c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin).replace(/\/$/, '');
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif' };
export const assetPath = (a: { id: string; sha256: string; content_type: string }) => `/e/a/${a.id}/${a.sha256.slice(0, 16)}.${EXT[a.content_type]}`;
/** Brands this person may use (ids). */
async function myBrands(c: Context<AppEnv>) {
  const m = c.get('member');
  return (await loadBrands(c.env.DB)).filter(b => canUseBrand(m, b));
}

/* ---------------- Custom fields ---------------- */
const fieldIn = z.object({ key: z.string().regex(FIELD_KEY, 'Keys use lower-case letters, digits and _ (for example renewal_date).'), label: z.string().trim().min(1, 'is required').max(80), type: z.enum(['text', 'number', 'date']).default('text') });

emailPlatform.get('/fields/:brand', async c => {
  const b = await requireBrand(c, c.req.param('brand'));
  const { results } = await c.env.DB.prepare('SELECT key, label, type FROM email_fields WHERE brand = ? ORDER BY sort, label').bind(b.id).all();
  return c.json({ fields: results });
});

emailPlatform.put('/fields/:brand', async c => {
  requireAdmin(c);
  const b = await requireBrand(c, c.req.param('brand'));
  const v = await body(c, z.object({ fields: z.array(fieldIn).max(30) }));
  const keys = v.fields.map(f => f.key);
  if (new Set(keys).size !== keys.length) fail(400, 'Each field needs its own key.');
  const db = c.env.DB, t = nowIso();
  // Values already stored stay on the contact; removing a field only hides it.
  await db.batch([
    db.prepare(`DELETE FROM email_fields WHERE brand = ?${keys.length ? ` AND key NOT IN (${keys.map(() => '?').join(',')})` : ''}`).bind(b.id, ...keys),
    ...v.fields.map((f, i) => db.prepare('INSERT INTO email_fields (brand, key, label, type, sort, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (brand, key) DO UPDATE SET label = excluded.label, type = excluded.type, sort = excluded.sort')
      .bind(b.id, f.key, f.label, f.type, i, t)),
  ]);
  await audit(c, 'Changed email custom fields', `${b.id}: ${keys.join(', ') || 'none'}`);
  return c.json({ ok: true });
});

async function brandFields(db: D1Database, brand: string) {
  return (await db.prepare('SELECT key, label, type FROM email_fields WHERE brand = ? ORDER BY sort, label').bind(brand).all<{ key: string; label: string; type: string }>()).results;
}
emailPlatform.get('/subscribers/:id/custom', async c => {
  const b = await requireBrand(c, c.req.query('brand') || '');
  const db = c.env.DB;
  const s = await db.prepare('SELECT s.custom FROM subscribers s JOIN subscriptions sub ON sub.subscriber_id = s.id AND sub.brand = ? WHERE s.id = ?').bind(b.id, c.req.param('id')).first<{ custom: string }>();
  if (!s) fail(404, 'Subscriber not found.');
  const fields = await brandFields(db, b.id), all = JSON.parse(s!.custom || '{}') as Record<string, unknown>;
  // Only this brand's fields are shown.
  return c.json({ fields, values: Object.fromEntries(fields.map(f => [f.key, all[f.key] == null ? '' : String(all[f.key])])) });
});

emailPlatform.put('/subscribers/:id/custom', async c => {
  const v = await body(c, z.object({ brand: z.string(), values: z.record(z.string().regex(FIELD_KEY), z.string().max(500)) }));
  const b = await requireBrand(c, v.brand);
  const db = c.env.DB, id = c.req.param('id');
  if (!(await db.prepare('SELECT 1 FROM subscriptions WHERE subscriber_id = ? AND brand = ?').bind(id, b.id).first())) fail(404, 'Subscriber not found.');
  const fields = await brandFields(db, b.id);
  const patch: Record<string, string | number | null> = {};
  for (const f of fields) {
    if (!(f.key in v.values)) continue;
    const val = v.values[f.key].trim();
    if (val && f.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(val)) fail(400, `${f.label} must be a date (YYYY-MM-DD).`);
    if (val && f.type === 'number' && !Number.isFinite(Number(val))) fail(400, `${f.label} must be a number.`);
    patch[f.key] = val || null; // null removes the value
  }
  await db.prepare('UPDATE subscribers SET custom = json_patch(custom, ?), updated_at = ? WHERE id = ?').bind(JSON.stringify(patch), nowIso(), id).run();
  return c.json({ ok: true });
});

/* ---------------- Image library ---------------- */
export const MAX_ASSET_BYTES = 5 * 1024 * 1024;

emailPlatform.get('/assets', async c => {
  const b = await requireBrand(c, c.req.query('brand') || '');
  const { results } = await c.env.DB.prepare(`SELECT a.id, a.brand, a.name, a.content_type, a.width, a.height, a.size, a.sha256, a.alt, a.source, a.archived_at, a.created_at, a.created_by, m.name AS created_by_name
    FROM email_assets a LEFT JOIN members m ON m.id = a.created_by WHERE a.brand = ? AND (a.archived_at IS NULL OR ? = '1') ORDER BY a.created_at DESC LIMIT 500`).bind(b.id, c.req.query('archived') ?? '').all<Record<string, string>>();
  const base = publicBase(c);
  return c.json({ assets: results.map(r => ({ ...toApi<Record<string, unknown>>(r), sha256: undefined, url: base + assetPath(r as never) })) });
});

/** Upload an image (raw bytes). Metadata is removed; the same image uploaded twice is kept once. */
emailPlatform.post('/assets', async c => {
  const b = await requireBrand(c, c.req.query('brand') || '');
  const name = (c.req.query('name') || 'image').trim().slice(0, 150), alt = (c.req.query('alt') || '').trim().slice(0, 300);
  const source = c.req.query('source') === 'canva' ? 'canva' : 'upload';
  const raw = new Uint8Array(await c.req.arrayBuffer());
  if (!raw.length) fail(400, 'Choose an image.');
  if (raw.length > MAX_ASSET_BYTES) fail(413, 'Images can be up to 5 MB. Export a smaller size (600–1200 px wide is plenty for email).');
  const img = readImage(raw);
  if (!img) fail(415, 'Use a PNG, JPG or GIF image.');
  if (img!.width > 4000 || img!.height > 8000) fail(400, 'That image is very large. Export it at most 4000 px wide.');
  const db = c.env.DB, sha = createHash('sha256').update(img!.data).digest('hex');
  const dup = await db.prepare('SELECT id, sha256, content_type FROM email_assets WHERE brand = ? AND sha256 = ? AND archived_at IS NULL').bind(b.id, sha).first<{ id: string; sha256: string; content_type: string }>();
  if (dup) return c.json({ id: dup.id, url: publicBase(c) + assetPath(dup), duplicate: true });
  const id = newId();
  await db.prepare('INSERT INTO email_assets (id, brand, name, content_type, width, height, size, sha256, data, alt, source, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, b.id, name, img!.type, img!.width, img!.height, img!.data.length, sha, img!.data, alt, source, c.get('member').id, nowIso()).run();
  await audit(c, 'Uploaded email image', `${b.id}: ${name} (${img!.width}×${img!.height})`);
  return c.json({ id, url: publicBase(c) + assetPath({ id, sha256: sha, content_type: img!.type }), width: img!.width, height: img!.height }, 201);
});

async function loadAsset(c: Context<AppEnv>, id: string) {
  const a = await c.env.DB.prepare('SELECT id, brand, name, created_by FROM email_assets WHERE id = ?').bind(id).first<{ id: string; brand: string; name: string; created_by: string }>();
  if (!a) fail(404, 'Image not found.');
  await requireBrand(c, a!.brand);
  return a!;
}
emailPlatform.patch('/assets/:id', async c => {
  const v = await body(c, z.object({ name: z.string().trim().min(1).max(150), alt: text(300) }));
  const a = await loadAsset(c, c.req.param('id'));
  await c.env.DB.prepare('UPDATE email_assets SET name = ?, alt = ? WHERE id = ?').bind(v.name, v.alt, a.id).run();
  return c.json({ ok: true });
});
/** Archiving hides an image from the library. It stays online, because emails already sent still show it. */
emailPlatform.post('/assets/:id/archive', async c => {
  const a = await loadAsset(c, c.req.param('id'));
  if (!isAdmin(c.get('member')) && a.created_by !== c.get('member').id) fail(403, 'Only the person who uploaded it or an administrator can archive it.');
  await c.env.DB.prepare('UPDATE email_assets SET archived_at = ? WHERE id = ?').bind(nowIso(), a.id).run();
  await audit(c, 'Archived email image', `${a.brand}: ${a.name}`);
  return c.json({ ok: true });
});

/* ---------------- Sign-up forms ---------------- */
export const FORM_FIELDS = ['firstName', 'lastName', 'company', 'jobTitle', 'city', 'province'] as const;
const origin = z.string().trim().toLowerCase().regex(/^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/, 'Each website must look like https://lawgirl.ca (no path).');
const formIn = z.object({
  brand: z.string(), name: z.string().trim().min(1, 'is required').max(150),
  fields: z.array(z.enum(FORM_FIELDS)).max(FORM_FIELDS.length).default(['firstName']),
  consentWording: z.string().trim().min(20, 'is too short').max(1000),
  tags: z.array(z.string().trim().min(1).max(60)).max(10).default([]), directoryId: z.string().nullable().default(null),
  redirectUrl: httpsUrl, allowedOrigins: z.array(origin).max(10).default([]), status: z.enum(['Active', 'Paused']).default('Active'),
});
async function checkForm(c: Context<AppEnv>, v: z.infer<typeof formIn>) {
  const b = await requireBrand(c, v.brand);
  // CASL: the request names who is asking and says consent can be withdrawn.
  const w = v.consentWording.toLowerCase();
  if (!w.includes(b.name.toLowerCase()) && !(b.legalName && w.includes(b.legalName.toLowerCase()))) fail(400, `The consent wording must name ${b.name}.`);
  if (!/unsubscribe|withdraw/.test(w)) fail(400, 'The consent wording must say they can unsubscribe at any time.');
  if (v.directoryId && !(await c.env.DB.prepare('SELECT 1 FROM email_directories WHERE id = ? AND brand = ?').bind(v.directoryId, b.id).first())) fail(400, 'Choose a directory of this brand.');
  return b;
}
const formOut = (c: Context<AppEnv>, r: Record<string, unknown>) => {
  const f = toApi<Record<string, unknown>>(r);
  return { ...f, fields: JSON.parse(String(r.fields)), tags: JSON.parse(String(r.tags)), allowedOrigins: JSON.parse(String(r.allowed_origins)), url: `${publicBase(c)}/f/${r.id}` };
};

emailPlatform.get('/forms', async c => {
  const ids = (await myBrands(c)).map(b => b.id);
  if (!ids.length) return c.json({ forms: [] });
  const { results } = await c.env.DB.prepare(`SELECT f.*, (SELECT COUNT(*) FROM email_pending_optins p WHERE p.form_id = f.id AND p.confirmed_at IS NULL AND p.expires_at > ?) AS pending
    FROM email_forms f WHERE f.brand IN (${ids.map(() => '?').join(',')}) ORDER BY f.created_at DESC`).bind(nowIso(), ...ids).all<Record<string, unknown>>();
  return c.json({ forms: results.map(r => formOut(c, r)), canEdit: isAdmin(c.get('member')) });
});

emailPlatform.get('/forms/:id', async c => {
  const db = c.env.DB, f = await db.prepare('SELECT * FROM email_forms WHERE id = ?').bind(c.req.param('id')).first<Record<string, unknown>>();
  if (!f) fail(404, 'Form not found.');
  await requireBrand(c, String(f!.brand));
  const { results } = await db.prepare('SELECT email, created_at, expires_at, confirmed_at, page_url FROM email_pending_optins WHERE form_id = ? ORDER BY created_at DESC LIMIT 100').bind(f!.id).all();
  return c.json({ form: formOut(c, f!), recent: rowsToApi(results), canEdit: isAdmin(c.get('member')) });
});

emailPlatform.post('/forms', async c => {
  requireAdmin(c);
  const v = await body(c, formIn);
  const b = await checkForm(c, v);
  const id = newId(), t = nowIso();
  await c.env.DB.prepare(`INSERT INTO email_forms (id, brand, name, fields, consent_wording, tags, directory_id, redirect_url, allowed_origins, status, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, b.id, v.name, JSON.stringify(v.fields), v.consentWording, JSON.stringify(v.tags), v.directoryId, v.redirectUrl, JSON.stringify(v.allowedOrigins), v.status, c.get('member').id, t, t).run();
  await audit(c, 'Created sign-up form', `${b.id}: ${v.name}`);
  return c.json({ id }, 201);
});

emailPlatform.put('/forms/:id', async c => {
  requireAdmin(c);
  const v = await body(c, formIn.extend({ rev }));
  const db = c.env.DB, cur = await db.prepare('SELECT brand, consent_wording FROM email_forms WHERE id = ?').bind(c.req.param('id')).first<{ brand: string; consent_wording: string }>();
  if (!cur) fail(404, 'Form not found.');
  if (cur!.brand !== v.brand) fail(400, 'A form can’t move to another brand. Create a new one.');
  await checkForm(c, v);
  // New wording is a new version, so the evidence shows exactly what each person agreed to.
  const changed = cur!.consent_wording !== v.consentWording;
  const r = await db.prepare(`UPDATE email_forms SET name = ?, fields = ?, consent_wording = ?, wording_version = wording_version + ?, tags = ?, directory_id = ?, redirect_url = ?, allowed_origins = ?, status = ?,
    updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`).bind(v.name, JSON.stringify(v.fields), v.consentWording, changed ? 1 : 0, JSON.stringify(v.tags), v.directoryId, v.redirectUrl, JSON.stringify(v.allowedOrigins), v.status, nowIso(), c.req.param('id'), v.rev).run();
  assertUpdated(r, 'This form');
  await audit(c, 'Changed sign-up form', `${v.brand}: ${v.name}${changed ? ' (new consent wording)' : ''}`);
  return c.json({ ok: true });
});

/* ---------------- Calendar ---------------- */
emailPlatform.get('/calendar', async c => {
  const from = c.req.query('from') ?? '', to = c.req.query('to') ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) fail(400, 'Give from and to dates.');
  if ((Date.parse(to) - Date.parse(from)) / 86400_000 > 92) fail(400, 'Show at most three months at a time.');
  const brands = await myBrands(c);
  if (!brands.length) return c.json({ mailings: [] });
  // Day in Toronto time: scheduled time for upcoming mailings, start time for the rest.
  const { results } = await c.env.DB.prepare(`SELECT id, brand, name, subject, status, approval_status, scheduled_at, started_at, finished_at, eligible_count, recipient_count, sent_count, click_count,
      COALESCE(scheduled_at, started_at) AS at FROM mailings
    WHERE brand IN (${brands.map(() => '?').join(',')}) AND COALESCE(scheduled_at, started_at) IS NOT NULL AND automation_id IS NULL
      AND date(COALESCE(scheduled_at, started_at), '-5 hours') BETWEEN date(?, '-1 day') AND date(?, '+1 day') ORDER BY at`).bind(...brands.map(b => b.id), from, to).all<Record<string, unknown>>();
  return c.json({ mailings: results.map(r => ({ ...toApi<Record<string, unknown>>(r), day: nyDate(new Date(String(r.at))) })).filter(m => m.day >= from && m.day <= to) });
});

/* ---------------- Analytics ---------------- */
const SUMS = `COUNT(*) AS mailings, COALESCE(SUM(sent_count), 0) AS sent, COALESCE(SUM(delivered_count), 0) AS delivered, COALESCE(SUM(click_count), 0) AS clicked,
  COALESCE(SUM(open_count), 0) AS opened, COALESCE(SUM(bounce_count), 0) AS bounced, COALESCE(SUM(complaint_count), 0) AS complaints, COALESCE(SUM(unsubscribe_count), 0) AS unsubscribed`;

emailPlatform.get('/analytics', async c => {
  const want = c.req.query('brand') || '';
  const brands = (await myBrands(c)).filter(b => !want || b.id === want);
  if (want && !brands.length) await requireBrand(c, want);
  const months = Math.min(24, Math.max(1, Number(c.req.query('months')) || 12));
  const db = c.env.DB, now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months + 1, 1)).toISOString();
  const last30 = new Date(now.getTime() - 30 * 86400_000).toISOString();
  const out = [];
  for (const b of brands) {
    const [byMonth, recent, campaigns] = await db.batch<Record<string, number | string>>([
      db.prepare(`SELECT substr(started_at, 1, 7) AS month, ${SUMS} FROM mailings WHERE brand = ? AND started_at >= ? GROUP BY month ORDER BY month`).bind(b.id, since),
      db.prepare(`SELECT ${SUMS} FROM mailings WHERE brand = ? AND started_at >= ?`).bind(b.id, last30),
      db.prepare(`SELECT ca.id, ca.name, ${SUMS.replace(/\b(sent_count|delivered_count|click_count|open_count|bounce_count|complaint_count|unsubscribe_count)\b/g, 'ml.$1')} FROM mailings ml JOIN campaigns ca ON ca.id = ml.campaign_id
        WHERE ml.brand = ? AND ml.started_at >= ? GROUP BY ca.id ORDER BY sent DESC LIMIT 20`).bind(b.id, since),
    ]);
    const br = await brandBreaker(db, b.id, now);
    out.push({ id: b.id, name: b.name, last30: recent.results[0], byMonth: byMonth.results, campaigns: campaigns.results, breaker: br });
  }
  return c.json({ brands: out, months });
});

/** Send the email totals to the Command Centre now (it also happens every hour). */
emailPlatform.post('/analytics/feed', async c => {
  requireAdmin(c);
  const n = await feedMetrics(c.env);
  await audit(c, 'Sent email results to the Command Centre', `${n} figures`);
  return c.json({ figures: n });
});
