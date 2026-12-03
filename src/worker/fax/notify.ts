import { providerReady, sendNotice } from '../email/mail';
import type { Env } from '../env';
import { newId, nowIso } from '../util';
import { ORG, type FaxSettings } from './core';

/**
 * Fax emails to staff and management. Each notice has a key, so the same notice is never sent twice even if the
 * scheduler runs again. Emails carry a link that needs signing in to Momentum; documents are never attached.
 */

const esc = (s: string) => s.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
const okEmail = (e: string) => /^[^\s@<>",]+@[^\s@<>",]+\.[^\s@<>",]+$/.test(e);

export type Notice = {
  key: string; faxId?: string | null; kind: string; to: (string | null | undefined)[]; subject: string; intro: string;
  rows?: [string, string][]; table?: { head: string[]; rows: string[][] }; link?: string; linkLabel?: string;
};

export const faxLink = (env: Env, path: string) => `${(env.PUBLIC_BASE_URL || '').replace(/\/$/, '')}/#/${path}`;

export async function notify(env: Env, s: FaxSettings, n: Notice) {
  const db = env.DB;
  const to = [...new Set(n.to.filter((x): x is string => !!x).map(x => x.trim().toLowerCase()).filter(okEmail))];
  // Claim the key first, so two runs can't both send it.
  const claimed = await db.prepare(`INSERT OR IGNORE INTO fax_notifications (id, org, key, fax_id, kind, recipients, subject, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'Sent', ?)`)
    .bind(newId(), ORG, n.key, n.faxId ?? null, n.kind, JSON.stringify(to), n.subject.slice(0, 300), nowIso()).run();
  if (!claimed.meta.changes) return 'already sent';
  const fromEmail = s.notifyFromEmail || (env.EMAIL_PROVIDER === 'log' ? 'fax-centre@example.test' : '');
  const skip = !to.length ? 'No one to send it to.' : !providerReady(env) ? 'Email sending isn’t configured.' : !fromEmail ? 'Set the “Send notices from” address in Fax Centre › Settings.' : '';
  if (skip) {
    await db.prepare("UPDATE fax_notifications SET status = 'Skipped', error = ? WHERE key = ?").bind(skip, n.key).run();
    return 'skipped';
  }
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:640px">
<div style="border-top:4px solid #4a1f61;padding:16px 0 4px"><strong style="color:#4a1f61">Momentum Fax Centre</strong></div>
<p>${esc(n.intro)}</p>
${n.rows?.length ? `<table style="border-collapse:collapse;font-size:14px">${n.rows.map(([k, v]) => `<tr><td style="padding:4px 14px 4px 0;color:#666;vertical-align:top">${esc(k)}</td><td style="padding:4px 0">${esc(v)}</td></tr>`).join('')}</table>` : ''}
${n.table?.rows.length ? `<table style="border-collapse:collapse;font-size:13px;margin-top:12px"><tr>${n.table.head.map(h => `<th style="text-align:left;border-bottom:1px solid #ccc;padding:4px 10px 4px 0">${esc(h)}</th>`).join('')}</tr>${n.table.rows.map(r => `<tr>${r.map(c => `<td style="border-bottom:1px solid #eee;padding:4px 10px 4px 0">${esc(c)}</td>`).join('')}</tr>`).join('')}</table>` : ''}
${n.link ? `<p style="margin-top:18px"><a href="${esc(n.link)}" style="background:#4a1f61;color:#fff;padding:9px 16px;text-decoration:none;display:inline-block">${esc(n.linkLabel ?? 'Open in Momentum')}</a></p><p style="color:#777;font-size:12px">You’ll need to sign in to Momentum. Documents are never attached to these emails.</p>` : ''}
<p style="color:#777;font-size:12px">The person responsible for this fax remains responsible for following up.</p></div>`;
  const text = [n.intro, '', ...(n.rows ?? []).map(([k, v]) => `${k}: ${v}`), ...(n.table?.rows.length ? ['', n.table.head.join(' | '), ...n.table.rows.map(r => r.join(' | '))] : []),
    ...(n.link ? ['', `${n.linkLabel ?? 'Open in Momentum'}: ${n.link}`, '(Sign-in required. Documents are never attached.)'] : [])].join('\n');
  const errors: string[] = [];
  for (const addr of to) {
    try {
      const r = await sendNotice(env, { fromName: s.notifyFromName || 'Momentum Fax Centre', fromEmail, to: addr, subject: n.subject, html, text });
      if (!r.ok) errors.push(`${addr}: ${r.error}`);
    } catch (e) { errors.push(`${addr}: ${(e as Error).message}`); }
  }
  if (errors.length) await db.prepare("UPDATE fax_notifications SET status = 'Failed', error = ? WHERE key = ?").bind(errors.join('; ').slice(0, 1000), n.key).run();
  return errors.length ? 'failed' : 'sent';
}

/** Email addresses for management, intake staff, and individual members. */
export async function recipients(db: D1Database, s: FaxSettings) {
  const intakeMembers = s.intakeMemberIds.length
    ? (await db.prepare(`SELECT email FROM members WHERE active = 1 AND removed_at IS NULL AND id IN (${s.intakeMemberIds.map(() => '?').join(',')})`).bind(...s.intakeMemberIds).all<{ email: string }>()).results.map(r => r.email)
    : [];
  return { management: s.managementEmails, intake: [...s.intakeEmails, ...intakeMembers] };
}
export async function memberEmail(db: D1Database, id: string | null | undefined) {
  if (!id) return null;
  return db.prepare('SELECT email FROM members WHERE id = ? AND active = 1').bind(id).first<string>('email');
}
