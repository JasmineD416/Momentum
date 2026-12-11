import { AwsClient } from 'aws4fetch';
import type { Env } from '../env';
import { fail, newId } from '../util';

/* ---------------- MIME ---------------- */
const b64 = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const wrap76 = (s: string) => s.replace(/.{1,76}/g, '$&\r\n').trimEnd();
/** RFC 2047 encoding for header text that isn't plain ASCII. */
const word = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
const addr = (name: string, email: string) => (name ? `"${word(name.replace(/["\\\r\n]/g, ''))}" <${email}>` : email);

export type Outgoing = {
  fromName: string; fromEmail: string; replyTo: string; to: string; subject: string; html: string; text: string;
  unsubscribeUrl: string; feedbackId: string;
  /** Second unsubscribe route in List-Unsubscribe (mailto:), for mail apps that don't do one-click. */
  unsubscribeMailto?: string;
  /** Amazon SES configuration set (per brand) and message tags for delivery events. */
  configurationSet?: string; tags?: Record<string, string>;
};

/**
 * A complete message with the headers Gmail and Yahoo require from bulk senders:
 * one-click unsubscribe (RFC 8058), a plain-text part, and a Feedback-ID for complaint reporting.
 */
export function buildMime(m: Outgoing) {
  const boundary = `=_momentum_${newId().replace(/-/g, '')}`;
  const headers = [
    `From: ${addr(m.fromName, m.fromEmail)}`,
    `To: ${m.to}`,
    ...(m.replyTo ? [`Reply-To: ${m.replyTo}`] : []),
    `Subject: ${word(m.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    `List-Unsubscribe: <${m.unsubscribeUrl}>${m.unsubscribeMailto ? `, <${m.unsubscribeMailto}>` : ''}`,
    'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
    `Feedback-ID: ${m.feedbackId}`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  return [
    ...headers, '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64(m.text)),
    `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64(m.html)),
    `--${boundary}--`, '',
  ].join('\r\n');
}

/* ---------------- Provider ---------------- */
export type SendResult = { ok: true; id: string } | { ok: false; error: string; retry: boolean };

/** Sent messages when EMAIL_PROVIDER is "log" (development and tests). */
export const outbox: { to: string; subject: string; raw: string; configurationSet?: string; tags?: Record<string, string> }[] = [];

function ses(env: Env) {
  if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY || !env.AWS_REGION) fail(500, 'Email sending isn’t configured yet (see GO-LIVE.md, “Email sending”).');
  return { client: new AwsClient({ accessKeyId: env.AWS_ACCESS_KEY_ID!, secretAccessKey: env.AWS_SECRET_ACCESS_KEY!, region: env.AWS_REGION!, service: 'ses' }), base: `https://email.${env.AWS_REGION}.amazonaws.com/v2/email` };
}

export function providerReady(env: Env) {
  if (env.EMAIL_PROVIDER === 'log') return env.ENVIRONMENT === 'development';
  return env.EMAIL_PROVIDER === 'ses' && !!(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY && env.AWS_REGION && env.EMAIL_SIGNING_SECRET && env.PUBLIC_BASE_URL);
}

export async function sendRaw(env: Env, m: Outgoing): Promise<SendResult> {
  return deliver(env, m.fromEmail, m.to, m.subject, buildMime(m), m.configurationSet, m.tags);
}

/** mailto: unsubscribe to the brand's reply-to (or from) mailbox; someone must act on these within 2 days. */
export const unsubscribeMailto = (s: { replyTo: string; fromEmail: string; fromName: string }) =>
  `mailto:${s.replyTo || s.fromEmail}?subject=${encodeURIComponent(`Unsubscribe from ${s.fromName}`)}`;

/**
 * A one-to-one staff notice (fax alerts and reports): no list headers, since it isn't bulk mail and can't be
 * unsubscribed from. Sent through the same Amazon SES account.
 */
export async function sendNotice(env: Env, n: { fromName: string; fromEmail: string; to: string; subject: string; html: string; text: string }): Promise<SendResult> {
  const boundary = `=_momentum_${newId().replace(/-/g, '')}`;
  const raw = [
    `From: ${addr(n.fromName, n.fromEmail)}`, `To: ${n.to}`, `Subject: ${word(n.subject)}`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated', `Content-Type: multipart/alternative; boundary="${boundary}"`, '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64(n.text)),
    `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64(n.html)),
    `--${boundary}--`, '',
  ].join('\r\n');
  return deliver(env, n.fromEmail, n.to, n.subject, raw);
}

async function deliver(env: Env, fromEmail: string, to: string, subject: string, raw: string, configurationSet?: string, tags?: Record<string, string>): Promise<SendResult> {
  if (env.EMAIL_PROVIDER === 'log') {
    if (env.ENVIRONMENT !== 'development') return { ok: false, error: 'The log provider only works in development.', retry: false };
    outbox.push({ to, subject, raw, configurationSet: configurationSet || env.SES_CONFIGURATION_SET || '', tags: tags ?? {} });
    return { ok: true, id: `log-${newId()}` };
  }
  if (env.EMAIL_PROVIDER !== 'ses') return { ok: false, error: 'EMAIL_PROVIDER must be "ses".', retry: false };
  const { client, base } = ses(env);
  const res = await client.fetch(`${base}/outbound-emails`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ FromEmailAddress: fromEmail, Destination: { ToAddresses: [to] }, Content: { Raw: { Data: b64(raw) } }, ...(configurationSet || env.SES_CONFIGURATION_SET ? { ConfigurationSetName: configurationSet || env.SES_CONFIGURATION_SET } : {}),
      ...(tags ? { EmailTags: Object.entries(tags).map(([Name, Value]) => ({ Name, Value: Value.replace(/[^A-Za-z0-9_.@-]/g, '_').slice(0, 256) })) } : {}) }),
  });
  const data = (await res.json().catch(() => ({}))) as { MessageId?: string; message?: string; Message?: string };
  if (res.ok && data.MessageId) return { ok: true, id: data.MessageId };
  const error = data.message || data.Message || `Amazon SES returned ${res.status}`;
  // Throttling and server errors are retried on the next run; rejections (bad address, unverified sender) are not.
  return { ok: false, error, retry: res.status === 429 || res.status >= 500 };
}

/** Whether Amazon SES has verified the sending domain and its DKIM signing. */
export async function checkIdentity(env: Env, domain: string) {
  if (env.EMAIL_PROVIDER === 'log') return { verified: true, dkim: 'SUCCESS (development)', mailFrom: '', mailFromStatus: 'SUCCESS (development)', records: [] as { name: string; value: string }[] };
  const { client, base } = ses(env);
  const res = await client.fetch(`${base}/identities/${encodeURIComponent(domain)}`);
  if (res.status === 404) return { verified: false, dkim: 'NOT_STARTED', mailFrom: '', mailFromStatus: 'NOT_SET', records: [] };
  const d = (await res.json()) as { VerifiedForSendingStatus?: boolean; DkimAttributes?: { Status?: string; Tokens?: string[] }; MailFromAttributes?: { MailFromDomain?: string; MailFromDomainStatus?: string } };
  return {
    verified: !!d.VerifiedForSendingStatus, dkim: d.DkimAttributes?.Status ?? 'UNKNOWN',
    mailFrom: d.MailFromAttributes?.MailFromDomain ?? '', mailFromStatus: d.MailFromAttributes?.MailFromDomainStatus ?? 'NOT_SET',
    records: (d.DkimAttributes?.Tokens ?? []).map(t => ({ name: `${t}._domainkey.${domain}`, value: `${t}.dkim.amazonses.com` })),
  };
}

/* ---------------- Signed unsubscribe links ---------------- */
const enc = new TextEncoder();
const b64url = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));
async function hmac(secret: string, data: string) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}
/**
 * Signing keys by id. Links are "<key id>.<data>.<signature>", so the secret can be rotated: put the old one in
 * EMAIL_SIGNING_OLD_KEYS ("k1:<secret>,k2:<secret>") and links already sent keep working.
 * Links from before key ids ("<data>.<signature>") are checked against every key.
 */
function keys(env: Env) {
  if (!env.EMAIL_SIGNING_SECRET || env.EMAIL_SIGNING_SECRET.length < 16) fail(500, 'EMAIL_SIGNING_SECRET isn’t set (see GO-LIVE.md).');
  const current = (env.EMAIL_SIGNING_KEY_ID || 'k1').replace(/[^a-z0-9]/gi, '') || 'k1';
  const map = new Map<string, string>([[current, env.EMAIL_SIGNING_SECRET!]]);
  for (const part of (env.EMAIL_SIGNING_OLD_KEYS || '').split(',')) {
    const i = part.indexOf(':');
    if (i > 0 && part.length - i > 16 && !map.has(part.slice(0, i).trim())) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return { current, map };
}
const sameText = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};
export type UnsubPayload = { subscriberId: string; brand: string; mailingId: string };
export async function unsubscribeToken(env: Env, p: UnsubPayload) {
  const { current, map } = keys(env);
  const data = b64url(enc.encode(`${p.subscriberId}|${p.brand}|${p.mailingId}`));
  return `${current}.${data}.${await hmac(map.get(current)!, `${current}.${data}`)}`;
}
export async function readUnsubscribeToken(env: Env, token: string): Promise<UnsubPayload | null> {
  const parts = token.split('.');
  const { map } = keys(env);
  let data = '';
  if (parts.length === 3) {
    const [kid, d, sig] = parts, secret = map.get(kid);
    if (!secret || !d || !sig || !sameText(await hmac(secret, `${kid}.${d}`), sig)) return null;
    data = d;
  } else if (parts.length === 2) {
    const [d, sig] = parts;
    if (!d || !sig) return null;
    let ok = false;
    for (const secret of map.values()) if (sameText(await hmac(secret, d), sig)) ok = true;
    if (!ok) return null;
    data = d;
  } else return null;
  const [subscriberId, brand, mailingId] = fromB64url(data).split('|');
  return subscriberId && brand ? { subscriberId, brand, mailingId: mailingId ?? '' } : null;
}
const base = (env: Env) => (env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
export const unsubscribeUrl = async (env: Env, p: UnsubPayload) => `${base(env)}/u/${await unsubscribeToken(env, p)}`;
/** The same signed token opens the brand's preference centre. */
export const preferencesUrl = async (env: Env, p: UnsubPayload) => `${base(env)}/p/${await unsubscribeToken(env, p)}`;
