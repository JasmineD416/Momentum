import { createHash, randomBytes } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { isEmailAddress } from '../../shared/email';
import { nyDate } from '../../shared/time';
import type { AppEnv } from '../env';
import { nowIso } from '../util';
import { consentStatements, loadBrands } from './consent';
import { providerReady, sendNotice } from './mail';
import { escHtml, page } from './public';
import { allow, clientIp } from './ratelimit';

/**
 * Public sign-up forms with double opt-in, and the email image files. No sign-in. A sign-up is recorded as express
 * consent only when the person clicks the link in the confirmation email.
 */
export const signupPublic = new Hono<AppEnv>();

const hash = (t: string) => createHash('sha256').update(t).digest('hex');
const ip = (c: Context<AppEnv>) => clientIp(h => c.req.header(h));
const baseOf = (c: Context<AppEnv>) => (c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin).replace(/\/$/, '');
const LABELS: Record<string, [string, number]> = { firstName: ['First name', 100], lastName: ['Last name', 100], company: ['Organization', 200], jobTitle: ['Job title', 150], city: ['City', 100], province: ['Province or state', 60] };
const MIN_FILL_MS = 3000;
const OPTIN_DAYS = 7;

/* ---------------- Email images ---------------- */
signupPublic.get('/e/a/:id/:file', async c => {
  const a = await c.env.DB.prepare('SELECT content_type, sha256, data FROM email_assets WHERE id = ?').bind(c.req.param('id')).first<{ content_type: string; sha256: string; data: ArrayBuffer | Uint8Array }>();
  if (!a || c.req.param('file').split('.')[0] !== a.sha256.slice(0, 16)) return c.text('Not found', 404);
  return new Response(new Uint8Array(a.data as ArrayBuffer), { headers: {
    'content-type': a.content_type, 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'", 'cross-origin-resource-policy': 'cross-origin',
  } });
});

/* ---------------- Sign-up forms ---------------- */
type FormRow = { id: string; brand: string; name: string; fields: string; consent_wording: string; wording_version: number; tags: string; directory_id: string | null; redirect_url: string; allowed_origins: string; status: string };
async function loadForm(c: Context<AppEnv>, id: string) {
  if (!/^[0-9a-f-]{20,40}$/i.test(id)) return null;
  const f = await c.env.DB.prepare('SELECT * FROM email_forms WHERE id = ?').bind(id).first<FormRow>();
  return f && f.status === 'Active' ? f : null;
}
const unavailable = () => page('Sign-up not available', '<h1>This sign-up form isn’t available</h1><p>It may have been closed. Please contact us directly.</p>', 404);
const checkEmail = (name: string) => page('Check your email', `<h1>Check your email</h1><p>If the address is right, you’ll get an email from ${escHtml(name)} in a few minutes. Click the link in it to confirm your subscription.</p><p class="muted">Nothing arrived? Check your spam folder.</p>`);

/** The hosted version of the form, for sharing as a link. */
signupPublic.get('/f/:id', async c => {
  const f = await loadForm(c, c.req.param('id'));
  if (!f) return unavailable();
  const brand = (await loadBrands(c.env.DB)).find(b => b.id === f.brand);
  const fields = (JSON.parse(f.fields) as string[]).filter(k => LABELS[k]);
  return page(`Subscribe: ${escHtml(brand?.name ?? '')}`, `<h1>Subscribe to ${escHtml(brand?.name ?? '')}</h1>
    <form method="post" action="/f/${f.id}">
      <label for="em">Email</label><input id="em" name="email" type="email" required maxlength="254" autocomplete="email">
      ${fields.map(k => `<label for="f-${k}">${LABELS[k][0]}</label><input id="f-${k}" name="${k}" maxlength="${LABELS[k][1]}">`).join('')}
      <input type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px">
      <input type="hidden" name="_ts" value="${Date.now()}">
      <label style="display:flex;gap:8px;align-items:flex-start;font-size:14px;margin-top:16px"><input type="checkbox" name="consent" value="yes" required style="width:auto;margin-top:3px"> <span>${escHtml(f.consent_wording)}</span></label>
      <p><button type="submit">Subscribe</button></p>
    </form>`);
});

signupPublic.post('/f/:id', async c => {
  const f = await loadForm(c, c.req.param('id'));
  if (!f) return unavailable();
  const db = c.env.DB, base = baseOf(c), who = ip(c);
  if (Number(c.req.header('content-length') || 0) > 16_384) return page('Too large', '<h1>That sign-up was too large</h1>', 413);
  // Only Momentum's own page and the websites listed on the form may post to it.
  const origin = (c.req.header('origin') || '').toLowerCase();
  const allowed = [new URL(base).origin, ...(JSON.parse(f.allowed_origins) as string[])];
  if (!origin || !allowed.includes(origin)) return page('Not allowed', '<h1>This form can’t be used from this website</h1>', 403);
  if (!allow(`f:ip:${who}`, 10, 3600_000) || !allow(`f:form:${f.id}`, 300, 3600_000)) return page('Too many requests', '<h1>Too many sign-ups</h1><p>Please try again later.</p>', 429);
  const brand = (await loadBrands(db)).find(b => b.id === f.brand);
  const d = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
  const val = (k: string, max: number) => (typeof d[k] === 'string' ? (d[k] as string) : '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
  const name = brand?.name ?? '';
  const done = () => (/^https:\/\//i.test(f.redirect_url) ? c.redirect(f.redirect_url, 303) : checkEmail(name));
  // Bots fill the hidden field or post instantly. They get the same answer and nothing happens.
  const ts = Number(val('_ts', 20));
  if (val('website', 200) || !ts || Date.now() - ts < MIN_FILL_MS || Date.now() - ts > 86400_000) return done();
  const email = val('email', 254).toLowerCase();
  if (!isEmailAddress(email)) return page('Check the address', '<h1>That email address doesn’t look right</h1><p>Go back and check it.</p>', 400);
  if (val('consent', 10) !== 'yes') return page('Consent needed', '<h1>Tick the box to subscribe</h1><p>Go back and tick the box to confirm you’d like our emails.</p>', 400);

  // From here on the answer is the same whether or not the address is known, blocked or already subscribed.
  const since = new Date(Date.now() - 86400_000).toISOString();
  const recent = await db.prepare('SELECT COUNT(*) AS n FROM email_pending_optins WHERE email = ? AND created_at > ?').bind(email, since).first<{ n: number }>();
  const blocked = await db.prepare("SELECT 1 FROM suppressions WHERE email = ? AND brand IN ('', ?)").bind(email, f.brand).first();
  const sender = await db.prepare('SELECT * FROM email_senders WHERE brand = ?').bind(f.brand).first<Record<string, string>>();
  const canSend = providerReady(c.env) && sender && sender.identity_status === 'Verified' && brand && brand.status !== 'Retired';
  if (!canSend) console.warn(`Sign-up on form ${f.id} not confirmed: ${brand?.id} can’t send email yet.`);
  if (Number(recent?.n ?? 0) >= 3 || blocked || !canSend) return done();

  const token = randomBytes(32).toString('base64url'), t = nowIso();
  const data = Object.fromEntries((JSON.parse(f.fields) as string[]).filter(k => LABELS[k]).map(k => [k, val(k, LABELS[k][1])]));
  await db.batch([
    db.prepare(`INSERT INTO email_pending_optins (token_hash, form_id, email, data, wording, wording_version, page_url, ip, user_agent, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(hash(token), f.id, email, JSON.stringify(data), f.consent_wording, f.wording_version, (c.req.header('referer') ?? '').slice(0, 500), who,
      (c.req.header('user-agent') ?? '').slice(0, 300), t, new Date(Date.now() + OPTIN_DAYS * 86400_000).toISOString()),
    db.prepare('UPDATE email_forms SET submitted_count = submitted_count + 1 WHERE id = ?').bind(f.id),
  ]);
  const link = `${base}/f/confirm/${token}`;
  const s = sender!, e = escHtml;
  const res = await sendNotice(c.env, {
    fromName: s.from_name, fromEmail: s.from_email, to: email, subject: `Please confirm your subscription to ${name}`,
    text: `Please confirm you'd like emails from ${name}:\n\n${link}\n\nYou agreed to: "${f.consent_wording}"\n\nIf you didn't ask for this, ignore this email and you won't be subscribed. The link works for ${OPTIN_DAYS} days.\n\n${brand?.legalName || name}\n${s.postal_address}\n${s.contact_line}`,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:auto;color:#222;line-height:1.5"><h2 style="font-size:20px">Confirm your subscription</h2>
      <p>Please confirm you’d like emails from ${e(name)}.</p><p><a href="${e(link)}" style="display:inline-block;background:${e(s.accent || '#C14B8A')};color:#fff;padding:12px 20px;border-radius:6px;text-decoration:none">Yes, subscribe me</a></p>
      <p style="font-size:13px;color:#555">You agreed to: “${e(f.consent_wording)}”</p><p style="font-size:13px;color:#555">If you didn’t ask for this, ignore this email and you won’t be subscribed. The link works for ${OPTIN_DAYS} days.</p>
      <p style="font-size:12px;color:#777;border-top:1px solid #eee;padding-top:10px">${e(brand?.legalName || name)}<br>${e(s.postal_address).replace(/\n/g, '<br>')}<br>${e(s.contact_line)}</p></div>`,
  }).catch(err => ({ ok: false as const, error: String(err), retry: false }));
  if (!res.ok) console.error(`Sign-up confirmation to form ${f.id} failed: ${res.error}`);
  return done();
});

type Pending = { token_hash: string; form_id: string; email: string; data: string; wording: string; wording_version: number; page_url: string; ip: string; created_at: string; expires_at: string; confirmed_at: string | null };
async function pending(c: Context<AppEnv>) {
  const token = c.req.param('token') ?? '';
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
  return c.env.DB.prepare('SELECT * FROM email_pending_optins WHERE token_hash = ?').bind(hash(token)).first<Pending>();
}
const expired = () => page('Link expired', '<h1>This link has expired or isn’t valid</h1><p>Sign up again and use the new link within a week.</p>', 404);

// A page with a button rather than confirming on GET, so mail scanners that open links don't subscribe anyone.
signupPublic.get('/f/confirm/:token', async c => {
  if (!allow(`fc:${ip(c)}`, 30, 3600_000)) return page('Too many requests', '<h1>Too many requests</h1>', 429);
  const p = await pending(c);
  if (!p || p.expires_at < nowIso()) return expired();
  if (p.confirmed_at) return page('Already confirmed', '<h1>You’re already subscribed</h1><p>Thanks, nothing more to do.</p>');
  return page('Confirm your subscription', `<h1>Confirm your subscription</h1><p>${escHtml(p.email)}</p><p class="muted">“${escHtml(p.wording)}”</p><form method="post"><button type="submit">Yes, subscribe me</button></form>`);
});

signupPublic.post('/f/confirm/:token', async c => {
  if (!allow(`fc:${ip(c)}`, 30, 3600_000)) return page('Too many requests', '<h1>Too many requests</h1>', 429);
  const p = await pending(c);
  if (!p || p.expires_at < nowIso()) return expired();
  const db = c.env.DB, t = nowIso();
  const f = await db.prepare('SELECT * FROM email_forms WHERE id = ?').bind(p.form_id).first<FormRow>();
  if (!f) return expired();
  // Only the first click counts.
  const claimed = await db.prepare('UPDATE email_pending_optins SET confirmed_at = ? WHERE token_hash = ? AND confirmed_at IS NULL').bind(t, p.token_hash).run();
  const name = (await loadBrands(db)).find(b => b.id === f.brand)?.name ?? '';
  const thanks = () => (/^https:\/\//i.test(f.redirect_url) ? c.redirect(f.redirect_url, 303) : page('Subscribed', `<h1>You’re subscribed</h1><p>Thanks. You’ll get emails from ${escHtml(name)}, and every one has a link to unsubscribe.</p>`));
  if (!claimed.meta.changes) return thanks();
  const d = JSON.parse(p.data) as Record<string, string>;
  await db.prepare(`INSERT INTO subscribers (id, email, first_name, last_name, company, job_title, city, province, country, created_at, updated_at)
    VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?, ?, ?, ?, 'CA', ?, ?) ON CONFLICT (email) DO NOTHING`)
    .bind(p.email, d.firstName ?? '', d.lastName ?? '', d.company ?? '', d.jobTitle ?? '', d.city ?? '', d.province ?? '', t, t).run();
  const s = await db.prepare('SELECT id, first_name, last_name, company, job_title, city, province FROM subscribers WHERE email = ?').bind(p.email).first<Record<string, string>>();
  const sid = s!.id;
  const cur = await db.prepare('SELECT status FROM subscriptions WHERE subscriber_id = ? AND brand = ?').bind(sid, f.brand).first<{ status: string }>();
  const stmts: D1PreparedStatement[] = [
    // Fill in details the person gave that we didn't have; never overwrite what staff recorded.
    db.prepare(`UPDATE subscribers SET first_name = COALESCE(NULLIF(first_name, ''), ?), last_name = COALESCE(NULLIF(last_name, ''), ?), company = COALESCE(NULLIF(company, ''), ?),
      job_title = COALESCE(NULLIF(job_title, ''), ?), city = COALESCE(NULLIF(city, ''), ?), province = COALESCE(NULLIF(province, ''), ?), updated_at = ? WHERE id = ?`)
      .bind(d.firstName ?? '', d.lastName ?? '', d.company ?? '', d.jobTitle ?? '', d.city ?? '', d.province ?? '', t, sid),
    ...consentStatements(db, { subscriberId: sid, brand: f.brand, actorId: null, source: 'signup_form', change: cur?.status === 'Unsubscribed' ? 'resubscribed' : cur ? 'basis_changed' : 'subscribed', fromValue: cur?.status ?? '' }, {
      basis: 'express_written', consentDate: nyDate(), method: 'signup_form',
      notes: `Sign-up form “${f.name}” (wording v${p.wording_version})${p.page_url ? ` on ${p.page_url}` : ''}; submitted ${p.created_at} from ${p.ip}; confirmed by email link`,
      requestWording: p.wording, ip: ip(c), userAgent: c.req.header('user-agent') ?? '',
    }),
    db.prepare('UPDATE email_forms SET confirmed_count = confirmed_count + 1 WHERE id = ?').bind(f.id),
  ];
  for (const tag of JSON.parse(f.tags) as string[]) stmts.push(
    db.prepare('INSERT OR IGNORE INTO email_tags (id, brand, name, created_at) VALUES (lower(hex(randomblob(16))), ?, ?, ?)').bind(f.brand, tag, t),
    db.prepare(`INSERT OR IGNORE INTO email_subscriber_tags (tag_id, subscriber_id, added_at) SELECT id, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM email_tags WHERE brand = ? AND name = ?`).bind(sid, f.brand, tag),
  );
  if (f.directory_id) stmts.push(db.prepare('INSERT OR IGNORE INTO email_directory_members (directory_id, subscriber_id, added_at) VALUES (?, ?, ?)').bind(f.directory_id, sid, t));
  await db.batch(stmts);
  return thanks();
});
