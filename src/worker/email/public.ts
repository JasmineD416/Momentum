import { Hono, type Context } from 'hono';
import type { AppEnv, Env } from '../env';
import { newId, nowIso } from '../util';
import { brandName, consentStatements, logStatement, unsubscribe } from './consent';
import { readUnsubscribeToken, type UnsubPayload } from './mail';
import { allow, clientIp } from './ratelimit';
import { verifySns, type SnsMessage } from './sns';

/**
 * Routes reachable without signing in (with /auth and /healthz): unsubscribe links and the preference centre from
 * emails, and Amazon SES delivery notifications.
 */
export const publicEmail = new Hono<AppEnv>();
export { unsubscribe };

export const page = (title: string, body: string, status = 200) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title>
<style>body{font-family:Arial,Helvetica,sans-serif;background:#f5f3f6;color:#222;margin:0;padding:48px 16px}main{max-width:460px;margin:auto;background:#fff;border-radius:10px;padding:28px;border-top:4px solid #C14B8A}h1{font-size:20px;margin:0 0 12px}button{background:#111;color:#fff;border:0;border-radius:6px;padding:11px 18px;font-size:15px;cursor:pointer}button.ghost{background:#fff;color:#111;border:1px solid #bbb}p{line-height:1.5}label{display:block;font-size:13px;margin:12px 0 4px}input{width:100%;box-sizing:border-box;padding:9px;border:1px solid #ccc;border-radius:6px;font-size:15px}form{margin:16px 0 0}.muted{color:#6b6470;font-size:13px}</style>
</head><body><main>${body}</main></body></html>`, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' } });
export const escHtml = (s: string) => s.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
const invalid = () => page('Link not valid', '<h1>This link isn’t valid</h1><p>It may have been copied incompletely. Reply to the email and ask to be removed, and we’ll take care of it.</p>', 400);

// Rate limits: generous for people, tight for anything scripted. Same limit for /u and /p.
const tooMany = () => page('Too many requests', '<h1>Too many requests</h1><p>Please wait a few minutes and try again.</p>', 429);
publicEmail.use('/u/*', async (c, next) => (allow(`up:${clientIp(h => c.req.header(h))}`, 60, 10 * 60_000) ? next() : tooMany()));
publicEmail.use('/p/*', async (c, next) => (allow(`up:${clientIp(h => c.req.header(h))}`, 60, 10 * 60_000) ? next() : tooMany()));

async function tokenOf(c: Context<AppEnv>) {
  try { return await readUnsubscribeToken(c.env, c.req.param('token') ?? ''); } catch { return null; }
}

// Showing a page first (rather than unsubscribing on GET) stops link scanners in corporate mail from unsubscribing people.
publicEmail.get('/u/:token', async c => {
  const p = await tokenOf(c);
  if (!p) return invalid();
  if (p.subscriberId === 'test') return page('Test email', '<h1>This was a test email</h1><p>Unsubscribe links in real mailings work from here.</p>');
  const name = escHtml(await brandName(c.env.DB, p.brand));
  return page('Unsubscribe', `<h1>Unsubscribe from ${name}</h1><p>You’ll stop receiving marketing emails from ${name}. This doesn’t affect other businesses or any legal matter you have with us.</p>
    <form method="post"><button type="submit">Unsubscribe</button></form>
    <p class="muted"><a href="/p/${escHtml(c.req.param('token') ?? '')}">Update your details instead</a></p>`);
});

// Handles both the button above and one-click unsubscribe from Gmail, Yahoo and Apple Mail (RFC 8058).
publicEmail.post('/u/:token', async c => {
  const p = await tokenOf(c);
  if (!p) return page('Link not valid', '<h1>This link isn’t valid</h1>', 400);
  if (p.subscriberId !== 'test') {
    const oneClick = /List-Unsubscribe=One-Click/i.test(await c.req.text().catch(() => ''));
    await unsubscribe(c.env, { subscriberId: p.subscriberId, brand: p.brand, mailingId: p.mailingId, label: oneClick ? 'One-click (mail app)' : 'Unsubscribe page', source: oneClick ? 'one_click' : 'link' });
  }
  const name = escHtml(await brandName(c.env.DB, p.brand));
  return page('Unsubscribed', `<h1>You’re unsubscribed</h1><p>You won’t receive more marketing emails from ${name}.</p>`);
});

/* ---------------- Preference centre ---------------- */
// Shows only this brand: listing the person's other subscriptions would reveal their relationship with other businesses.
const RESUBSCRIBE_WORDING = (name: string) => `Yes, send me emails from ${name}. I can unsubscribe at any time.`;

async function preferences(c: Context<AppEnv>, p: UnsubPayload, note = '') {
  const db = c.env.DB;
  const name = escHtml(await brandName(db, p.brand));
  const row = await db.prepare('SELECT s.first_name, s.last_name, s.company, sub.status FROM subscribers s LEFT JOIN subscriptions sub ON sub.subscriber_id = s.id AND sub.brand = ? WHERE s.id = ?')
    .bind(p.brand, p.subscriberId).first<{ first_name: string; last_name: string; company: string; status: string | null }>();
  if (!row || !row.status) return invalid();
  const subscribed = row.status === 'Subscribed';
  return page(`${name} email preferences`, `<h1>${name} email preferences</h1>${note ? `<p><strong>${escHtml(note)}</strong></p>` : ''}
    <p>You are ${subscribed ? 'subscribed to' : '<strong>not</strong> subscribed to'} marketing emails from ${name}.</p>
    <form method="post"><input type="hidden" name="action" value="update">
      <label for="fn">First name</label><input id="fn" name="firstName" maxlength="100" value="${escHtml(row.first_name)}">
      <label for="ln">Last name</label><input id="ln" name="lastName" maxlength="100" value="${escHtml(row.last_name)}">
      <label for="co">Organization</label><input id="co" name="company" maxlength="200" value="${escHtml(row.company)}">
      <p><button type="submit">Save my details</button></p></form>
    ${subscribed
      ? `<form method="post"><input type="hidden" name="action" value="unsubscribe"><button class="ghost" type="submit">Unsubscribe from ${name}</button></form>`
      : `<form method="post"><input type="hidden" name="action" value="resubscribe"><p>${escHtml(RESUBSCRIBE_WORDING(await brandName(db, p.brand)))}</p><button type="submit">Subscribe again</button></form>`}
    <p class="muted">This page only changes your emails from ${name}.</p>`);
}

publicEmail.get('/p/:token', async c => {
  const p = await tokenOf(c);
  if (!p) return invalid();
  if (p.subscriberId === 'test') return page('Test email', '<h1>This was a test email</h1><p>The preference centre works from real mailings.</p>');
  return preferences(c, p);
});

publicEmail.post('/p/:token', async c => {
  const p = await tokenOf(c);
  if (!p) return invalid();
  if (p.subscriberId === 'test') return page('Test email', '<h1>This was a test email</h1>');
  const db = c.env.DB, f = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
  const field = (k: string, max: number) => String(f[k] ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
  const sub = await db.prepare('SELECT sub.status, s.email FROM subscriptions sub JOIN subscribers s ON s.id = sub.subscriber_id WHERE sub.subscriber_id = ? AND sub.brand = ?')
    .bind(p.subscriberId, p.brand).first<{ status: string; email: string }>();
  if (!sub) return invalid();
  const action = String(f.action ?? '');
  if (action === 'update') {
    await db.batch([
      db.prepare('UPDATE subscribers SET first_name = ?, last_name = ?, company = ?, updated_at = ?, rev = rev + 1 WHERE id = ?').bind(field('firstName', 100), field('lastName', 100), field('company', 200), nowIso(), p.subscriberId),
      logStatement(db, { subscriberId: p.subscriberId, brand: p.brand, change: 'details_updated', source: 'preference_centre', mailingId: p.mailingId }),
    ]);
    return preferences(c, p, 'Your details are saved.');
  }
  if (action === 'unsubscribe') {
    await unsubscribe(c.env, { subscriberId: p.subscriberId, brand: p.brand, mailingId: p.mailingId, label: 'Preference centre', source: 'preference_centre' });
    return preferences(c, p, 'You’re unsubscribed.');
  }
  if (action === 'resubscribe' && sub.status === 'Unsubscribed') {
    // A bounce or spam complaint blocks every brand and isn't undone from here. Same page either way.
    const blocked = await db.prepare("SELECT 1 FROM suppressions WHERE email = ? AND brand IN ('', ?)").bind(sub.email, p.brand).first();
    if (!blocked) {
      const name = await brandName(db, p.brand);
      await db.batch(consentStatements(db, { subscriberId: p.subscriberId, brand: p.brand, actorId: null, source: 'preference_centre', change: 'resubscribed', fromValue: 'Unsubscribed' }, {
        basis: 'express_written', consentDate: nowIso().slice(0, 10), method: 'preference_centre', notes: 'Subscribed again from the preference centre',
        requestWording: RESUBSCRIBE_WORDING(name), ip: clientIp(h => c.req.header(h)), userAgent: c.req.header('user-agent') ?? '',
      }));
    }
    return preferences(c, p, 'Thanks. Your choice is saved.');
  }
  return preferences(c, p);
});

/* ---------------- Amazon SES notifications (through SNS) ---------------- */
type SesEvent = {
  eventType?: string; notificationType?: string; mail?: { messageId?: string; timestamp?: string };
  bounce?: { bounceType?: string; bounceSubType?: string; bouncedRecipients?: { emailAddress: string; diagnosticCode?: string }[] };
  complaint?: { complainedRecipients?: { emailAddress: string }[]; complaintFeedbackType?: string };
  click?: { link?: string; timestamp?: string }; open?: { timestamp?: string }; delivery?: { timestamp?: string };
};

const sameSecret = (a: string, b: string) => {
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};
const TYPES: Record<string, string> = { Send: 'send', Delivery: 'delivery', Bounce: 'bounce', Complaint: 'complaint', Reject: 'reject', DeliveryDelay: 'delay', Open: 'open', Click: 'click', 'Rendering Failure': 'rendering_failure' };
/** Click links without query values that look personal (an email address). */
const cleanUrl = (u: string) => {
  try { const x = new URL(u); for (const [k, v] of [...x.searchParams]) if (v.includes('@')) x.searchParams.delete(k); return x.toString().slice(0, 500); } catch { return ''; }
};

/** Apply one SES event. `eventId` (the SNS MessageId) makes a repeated delivery a no-op. */
export async function applySesEvent(env: Env, ev: SesEvent, eventId: string) {
  const db = env.DB, t = nowIso(), raw = ev.eventType || ev.notificationType || '', type = TYPES[raw] ?? raw.toLowerCase().slice(0, 30), messageId = ev.mail?.messageId ?? '';
  if (await db.prepare('SELECT 1 FROM email_events WHERE id = ?').bind(eventId).first()) return 'duplicate';
  const rcp = messageId ? await db.prepare('SELECT r.id, r.mailing_id, r.subscriber_id, m.brand FROM mailing_recipients r JOIN mailings m ON m.id = r.mailing_id WHERE r.provider_id = ?').bind(messageId).first<Record<string, string>>() : null;
  const at = ev.click?.timestamp ?? ev.open?.timestamp ?? ev.delivery?.timestamp ?? ev.mail?.timestamp ?? t;
  const stmts: D1PreparedStatement[] = [
    db.prepare('INSERT INTO email_events (id, provider_id, mailing_id, subscriber_id, brand, type, subtype, url, at, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(eventId, messageId, rcp?.mailing_id ?? null, rcp?.subscriber_id ?? null, rcp?.brand ?? null, type,
        [ev.bounce?.bounceType, ev.bounce?.bounceSubType].filter(Boolean).join('/') || ev.complaint?.complaintFeedbackType || '', type === 'click' ? cleanUrl(ev.click?.link ?? '') : '', at, t),
  ];
  const counter = (col: 'delivered_at' | 'first_click_at' | 'first_open_at', count: string) => rcp && stmts.push(
    db.prepare(`UPDATE mailing_recipients SET ${col} = ? WHERE id = ? AND ${col} IS NULL`).bind(at, rcp.id),
    db.prepare(`UPDATE mailings SET ${count} = ${count} + changes() WHERE id = ?`).bind(rcp.mailing_id),
  );
  if (type === 'delivery') counter('delivered_at', 'delivered_count');
  if (type === 'click') counter('first_click_at', 'click_count');
  if (type === 'open') counter('first_open_at', 'open_count');
  const suppress = (email: string, reason: 'Hard bounce' | 'Complaint', detail: string) => {
    stmts.push(db.prepare("INSERT OR IGNORE INTO suppressions (email, brand, reason, detail, created_at) VALUES (?, '', ?, ?, ?)").bind(email.toLowerCase(), reason, detail.slice(0, 300), t));
    if (rcp) stmts.push(logStatement(db, { subscriberId: rcp.subscriber_id, brand: rcp.brand, change: 'suppressed', to: reason, source: 'ses', mailingId: rcp.mailing_id }));
  };
  if (type === 'bounce' && ev.bounce?.bounceType === 'Permanent') {
    for (const r of ev.bounce.bouncedRecipients ?? []) suppress(r.emailAddress, 'Hard bounce', r.diagnosticCode ?? '');
    if (rcp) stmts.push(
      db.prepare('UPDATE mailing_recipients SET bounced = 1 WHERE id = ? AND bounced = 0').bind(rcp.id),
      db.prepare('UPDATE mailings SET bounce_count = bounce_count + changes() WHERE id = ?').bind(rcp.mailing_id),
    );
  } else if (type === 'complaint') {
    for (const r of ev.complaint?.complainedRecipients ?? []) suppress(r.emailAddress, 'Complaint', ev.complaint?.complaintFeedbackType ?? '');
    if (rcp) stmts.push(
      db.prepare('UPDATE mailing_recipients SET complained = 1 WHERE id = ? AND complained = 0').bind(rcp.id),
      db.prepare('UPDATE mailings SET complaint_count = complaint_count + changes() WHERE id = ?').bind(rcp.mailing_id),
    );
  }
  // One transaction; a second copy arriving at the same moment fails on the event id and changes nothing.
  try { await db.batch(stmts); } catch (e) { if (/UNIQUE|PRIMARY KEY/i.test(String((e as Error).message))) return 'duplicate'; throw e; }
  return type || 'unknown';
}

publicEmail.post('/hooks/ses', async c => {
  const env = c.env;
  if (!env.SES_WEBHOOK_TOKEN || !sameSecret(c.req.query('token') ?? '', env.SES_WEBHOOK_TOKEN)) return c.text('Forbidden', 403);
  let msg: SnsMessage;
  try { msg = JSON.parse(await c.req.text()); } catch { return c.text('Bad request', 400); }
  if (!(await verifySns(msg))) return c.text('Signature not valid', 403);
  if (env.SES_TOPIC_ARN && msg.TopicArn !== env.SES_TOPIC_ARN) return c.text('Wrong topic', 403);
  if (msg.Type === 'SubscriptionConfirmation') {
    // Confirm only with Amazon SNS itself.
    const u = (() => { try { return new URL(msg.SubscribeURL ?? ''); } catch { return null; } })();
    if (!u || u.protocol !== 'https:' || !/^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(u.hostname)) return c.text('Bad confirmation URL', 400);
    await fetch(u.toString(), { redirect: 'error' });
    return c.text('Subscribed');
  }
  if (msg.Type === 'Notification' && msg.Message) {
    let ev: SesEvent;
    try { ev = JSON.parse(msg.Message); } catch { return c.text('Bad message', 400); }
    return c.text(`Processed ${await applySesEvent(env, ev, msg.MessageId || newId())}`);
  }
  return c.text('Ignored');
});
