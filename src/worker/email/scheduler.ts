import { renderEmail, type Block, type MailContent, type Sender } from '../../shared/email';
import { nyDate } from '../../shared/time';
import type { Env } from '../env';
import { newId, toApi } from '../util';
import { loadBrands, type BrandRow } from './consent';
import { AUDIENCE_FROM, Params, audienceCondition, frequencyCutoff, gateReason, parseAudience, segmentLoader } from './gate';
import { runAutomations } from './automation';
import { brandBreaker, breakerText, effectiveLimit, feedMetrics } from './platform';
import { preferencesUrl, providerReady, sendRaw, unsubscribeMailto, unsubscribeUrl } from './mail';

/** Pause a mailing when bounces or spam complaints pass the levels mailbox providers penalize. */
export const LIMITS = { minSample: 100, bounceRate: 0.05, complaintRate: 0.003 };
const STUCK_MINUTES = 15;

export const senderFromRow = (r: Record<string, unknown>, brand?: BrandRow) => ({ ...toApi<Sender & { contactLine: string; privacyUrl: string }>(r), legalName: brand?.legalName ?? '' });
export const contentOf = (m: Record<string, unknown>): MailContent => ({
  subject: String(m.subject), preheader: String(m.preheader), format: m.format as MailContent['format'], body: String(m.body),
  blocks: m.blocks ? (JSON.parse(String(m.blocks)) as Block[]) : null,
});

/**
 * Mailing-level conditions (gate rule 1 and 2): the brand is active, its sender is complete and its domain verified,
 * and this exact version of the mailing was approved. '' when it may send.
 */
export function mailingProblem(m: Record<string, unknown>, brand: BrandRow | undefined, sender: Record<string, unknown> | null) {
  if (!brand || brand.status !== 'Active') return 'The brand isn’t active for email. An administrator sets it up under Email lists.';
  if (!sender || !sender.from_email || !String(sender.postal_address ?? '').trim() || !String(sender.contact_line ?? '').trim()) return 'The brand’s sender settings are incomplete (from address, postal address and contact line).';
  if (sender.identity_status !== 'Verified') return 'The sending domain isn’t verified in Amazon SES yet. Use “Check domain” on the brand.';
  if (m.approval_status !== 'Approved' || Number(m.approved_rev) !== Number(m.content_rev)) return 'This version of the mailing hasn’t been approved.';
  return '';
}

/** Custom field values as strings (for merge tags). */
export function customOf(raw: unknown): Record<string, string> {
  try { const o = JSON.parse(String(raw || '{}')); return o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v == null ? '' : String(v)])) : {}; } catch { return {}; }
}

async function startDue(env: Env, now: Date, brands: BrandRow[]) {
  const db = env.DB, today = nyDate(now), stamp = now.toISOString();
  const { results } = await db.prepare("SELECT * FROM mailings WHERE status = 'Scheduled' AND scheduled_at <= ?").bind(stamp).all<Record<string, unknown>>();
  for (const m of results) {
    const brand = brands.find(b => b.id === m.brand);
    const sender = await db.prepare('SELECT * FROM email_senders WHERE brand = ?').bind(m.brand).first<Record<string, unknown>>();
    let problem = mailingProblem(m, brand, sender);
    if (!problem && !m.breaker_override_at) { const b = await brandBreaker(db, String(m.brand), now); if (b.tripped) problem = breakerText(b); }
    if (problem) {
      await db.prepare("UPDATE mailings SET status = 'Draft', scheduled_at = NULL, pause_reason = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND status = 'Scheduled'").bind(`Not started: ${problem}`, stamp, m.id).run();
      continue;
    }
    // Only one run can move a mailing from Scheduled to Sending.
    const claimed = await db.prepare("UPDATE mailings SET status = 'Sending', started_at = ?, pause_reason = '', updated_at = ?, rev = rev + 1 WHERE id = ? AND status = 'Scheduled'").bind(stamp, stamp, m.id).run();
    if (!claimed.meta.changes) continue;
    // The audience is fixed when sending starts. Everyone it matches is recorded: eligible people are queued, the rest
    // are skipped with the reason. Each queued address is checked again just before its message goes out.
    const p = new Params();
    const mid = p.add(m.id), brandP = p.add(m.brand);
    const cond = audienceCondition(parseAudience(String(m.audience)), p, String(m.brand), await segmentLoader(db, String(m.brand)));
    const reason = gateReason(p, { brand: String(m.brand), today, mailingId: String(m.id), frequencyCutoff: frequencyCutoff(now, brand!.frequencyDays) });
    await db.prepare(`INSERT OR IGNORE INTO mailing_recipients (id, mailing_id, subscriber_id, email, status, skip_reason, error)
      SELECT lower(hex(randomblob(16))), ${mid}, id, email, CASE WHEN why = '' THEN 'Queued' ELSE 'Skipped' END, why, why
      FROM (SELECT s.id AS id, lower(s.email) AS email, ${reason} AS why ${AUDIENCE_FROM} WHERE sub.brand = ${brandP} AND ${cond})`).bind(...p.values).run();
    await db.prepare(`UPDATE mailings SET recipient_count = (SELECT COUNT(*) FROM mailing_recipients WHERE mailing_id = ?1 AND status <> 'Skipped'),
      eligible_count = (SELECT COUNT(*) FROM mailing_recipients WHERE mailing_id = ?1 AND status <> 'Skipped'),
      blocked_count = (SELECT COUNT(*) FROM mailing_recipients WHERE mailing_id = ?1 AND status = 'Skipped') WHERE id = ?1`).bind(m.id).run();
  }
}

async function safetyPause(env: Env) {
  await env.DB.prepare(`UPDATE mailings SET status = 'Paused', pause_reason = CASE
      WHEN complaint_count * 1.0 / sent_count > ?2 THEN 'Paused automatically: spam complaints are above 0.3%. Check the list before resuming.'
      ELSE 'Paused automatically: bounces are above 5%. Clean the list before resuming.' END, rev = rev + 1
    WHERE status = 'Sending' AND sent_count >= ?1 AND (complaint_count * 1.0 / sent_count > ?2 OR bounce_count * 1.0 / sent_count > ?3)`)
    .bind(LIMITS.minSample, LIMITS.complaintRate, LIMITS.bounceRate).run();
}

type Claimed = { id: string; email: string; subscriber_id: string; first_name: string; last_name: string; company: string; job_title: string; province: string; custom: string; basis: string | null; evidence_id: string | null; why: string };

/** Send up to `limit` messages of one mailing. Returns messages attempted (sent or failed) and whether SES throttled. */
async function sendSome(env: Env, m: Record<string, unknown>, brand: BrandRow, sRow: Record<string, unknown>, limit: number, now: Date) {
  const db = env.DB, today = nyDate(now), brandId = brand.id;
  const sender = senderFromRow(sRow, brand);
  const claim = newId();
  await db.prepare(`UPDATE mailing_recipients SET status = 'Sending', claim = ?, claimed_at = ? WHERE id IN (SELECT id FROM mailing_recipients WHERE mailing_id = ? AND status = 'Queued' LIMIT ?)`)
    .bind(claim, now.toISOString(), m.id, limit).run();
  const p = new Params();
  const reason = gateReason(p, { brand: brandId, today, mailingId: String(m.id), frequencyCutoff: frequencyCutoff(now, brand.frequencyDays) });
  const { results: batch } = await db.prepare(`SELECT r.id, r.email, r.subscriber_id, s.first_name, s.last_name, s.company, s.job_title, s.province, s.custom, sub.consent_basis AS basis, sub.latest_evidence_id AS evidence_id,
      CASE WHEN sub.subscriber_id IS NULL THEN 'Not on this list' ELSE ${reason} END AS why
    FROM mailing_recipients r JOIN subscribers s ON s.id = r.subscriber_id LEFT JOIN subscriptions sub ON sub.subscriber_id = r.subscriber_id AND sub.brand = ${p.add(brandId)}
    WHERE r.claim = ${p.add(claim)}`).bind(...p.values).all<Claimed>();
  if (!batch.length) return { used: 0, ok: 0, bad: 0, throttled: false, stopped: false };
  const content = contentOf(m);
  const updates: D1PreparedStatement[] = [];
  let ok = 0, bad = 0, throttled = false, stopped = '';
  const one = async (r: Claimed) => {
    if (stopped) {
      updates.push(stopped === 'Cancelled'
        ? db.prepare("UPDATE mailing_recipients SET status = 'Skipped', skip_reason = 'Mailing cancelled', error = 'Mailing cancelled', claim = NULL WHERE id = ?").bind(r.id)
        : db.prepare("UPDATE mailing_recipients SET status = 'Queued', claim = NULL WHERE id = ?").bind(r.id));
      return;
    }
    if (r.why) { updates.push(db.prepare("UPDATE mailing_recipients SET status = 'Skipped', skip_reason = ?, error = ?, claim = NULL WHERE id = ?").bind(r.why, r.why, r.id)); return; }
    if (throttled) { updates.push(db.prepare("UPDATE mailing_recipients SET status = 'Queued', claim = NULL WHERE id = ?").bind(r.id)); return; }
    const token = { subscriberId: r.subscriber_id, brand: brandId, mailingId: String(m.id) };
    const unsub = await unsubscribeUrl(env, token);
    const msg = renderEmail(sender, content, { email: r.email, firstName: r.first_name, lastName: r.last_name, company: r.company, jobTitle: r.job_title, province: r.province, custom: customOf(r.custom) },
      { unsubscribe: unsub, preferences: await preferencesUrl(env, token) });
    let res;
    try {
      res = await sendRaw(env, {
        fromName: sender.fromName, fromEmail: sender.fromEmail, replyTo: sender.replyTo, to: r.email, subject: msg.subject, html: msg.html, text: msg.text,
        unsubscribeUrl: unsub, unsubscribeMailto: unsubscribeMailto(sender), feedbackId: `${String(m.id).slice(0, 8)}:${brandId}:momentum`,
        configurationSet: String(sRow.configuration_set || ''), tags: { brand: brandId, mailing: String(m.id) },
      });
    } catch (e) { res = { ok: false as const, error: String((e as Error).message || e), retry: true }; }
    if (res.ok) {
      ok++;
      updates.push(db.prepare("UPDATE mailing_recipients SET status = 'Sent', provider_id = ?, sent_at = ?, basis = ?, evidence_id = ?, claim = NULL WHERE id = ?").bind(res.id, new Date().toISOString(), r.basis ?? '', r.evidence_id, r.id));
    } else if (res.retry) { throttled = true; updates.push(db.prepare("UPDATE mailing_recipients SET status = 'Queued', claim = NULL, error = ? WHERE id = ?").bind(res.error.slice(0, 300), r.id)); }
    else { bad++; updates.push(db.prepare("UPDATE mailing_recipients SET status = 'Failed', error = ?, claim = NULL WHERE id = ?").bind(res.error.slice(0, 300), r.id)); }
  };
  // A few at a time keeps well under Amazon SES's per-second sending rate. A pause or cancel takes effect between groups.
  for (let i = 0; i < batch.length; i += 5) {
    if (!stopped) {
      const st = (await db.prepare('SELECT status FROM mailings WHERE id = ?').bind(m.id).first<{ status: string }>())?.status ?? 'Cancelled';
      if (st !== 'Sending') stopped = st;
    }
    await Promise.all(batch.slice(i, i + 5).map(one));
  }
  updates.push(
    db.prepare('UPDATE mailings SET sent_count = sent_count + ?, failed_count = failed_count + ?, updated_at = ? WHERE id = ?').bind(ok, bad, new Date().toISOString(), m.id),
    // Only messages accepted by Amazon SES count against the daily limit.
    db.prepare('INSERT INTO send_counts (brand, day, n) VALUES (?, ?, ?) ON CONFLICT (brand, day) DO UPDATE SET n = n + excluded.n').bind(brandId, today, ok),
  );
  await db.batch(updates);
  return { used: ok + bad, ok, bad, throttled, stopped: !!stopped };
}

/** One scheduler pass. Runs every minute from the cron trigger. */
export async function runScheduler(env: Env, now = new Date()) {
  const db = env.DB, today = nyDate(now);
  if (!providerReady(env)) return { sent: 0, failed: 0, note: 'Email sending isn’t configured.' };
  // Messages claimed by a run that died are marked failed rather than retried, so nobody gets the same email twice.
  await db.prepare("UPDATE mailing_recipients SET status = 'Failed', error = 'Interrupted while sending; not retried to avoid a duplicate.', claim = NULL WHERE status = 'Sending' AND claimed_at < ?")
    .bind(new Date(now.getTime() - STUCK_MINUTES * 60000).toISOString()).run();
  const brands = await loadBrands(db);
  await startDue(env, now, brands);
  // Automations queue their messages on their step mailings before this run's sending.
  await runAutomations(env, now).catch(e => console.error('Automations failed', e));
  await safetyPause(env);

  const total = Math.max(1, Math.min(1000, Number(env.SEND_BATCH_SIZE) || 100));
  let sent = 0, failed = 0, throttled = false;
  const { results: active } = await db.prepare("SELECT * FROM mailings WHERE status = 'Sending' ORDER BY started_at").all<Record<string, unknown>>();
  // Fair queue: the run's allowance is shared between brands, so one large mailing doesn't hold up the others.
  const byBrand = new Map<string, Record<string, unknown>[]>();
  for (const m of active) byBrand.set(String(m.brand), [...(byBrand.get(String(m.brand)) ?? []), m]);
  const share = Math.max(1, Math.floor(total / Math.max(1, byBrand.size)));
  for (const [brandId, mailings] of byBrand) {
    if (throttled) break;
    const brand = brands.find(b => b.id === brandId);
    const sRow = await db.prepare('SELECT * FROM email_senders WHERE brand = ?').bind(brandId).first<Record<string, unknown>>();
    const used = Number((await db.prepare('SELECT n FROM send_counts WHERE brand = ? AND day = ?').bind(brandId, today).first<{ n: number }>())?.n ?? 0);
    let allowance = Math.min(share, effectiveLimit(sRow, today) - used);
    for (const m of mailings) {
      const problem = mailingProblem(m, brand, sRow);
      if (problem) {
        await db.prepare("UPDATE mailings SET status = 'Paused', pause_reason = ?, rev = rev + 1 WHERE id = ? AND status = 'Sending'").bind(`Paused: ${problem}`, m.id).run();
        continue;
      }
      // Skipped addresses don't use the allowance, so keep claiming until it's spent or the queue is empty.
      for (let guard = 0; allowance > 0 && !throttled && guard < 20; guard++) {
        const r = await sendSome(env, m, brand!, sRow!, allowance, now);
        if (!r.used && !r.throttled && !(await db.prepare("SELECT 1 FROM mailing_recipients WHERE mailing_id = ? AND status = 'Queued' LIMIT 1").bind(m.id).first())) break;
        allowance -= r.used; sent += r.ok; failed += r.bad; throttled = r.throttled;
        if (r.stopped) break;
      }
    }
  }
  await db.prepare(`UPDATE mailings SET status = 'Sent', finished_at = ?, rev = rev + 1 WHERE status = 'Sending'
    AND NOT EXISTS (SELECT 1 FROM mailing_recipients r WHERE r.mailing_id = mailings.id AND r.status IN ('Queued', 'Sending'))`).bind(new Date().toISOString()).run();
  // Once an hour, refresh the Command Centre's email results.
  if (now.getUTCMinutes() === 7) {
    await feedMetrics(env, now).catch(e => console.error('Email metrics feed failed', e));
    // Unconfirmed sign-ups are kept 30 days after their link expires, then removed.
    await db.prepare('DELETE FROM email_pending_optins WHERE confirmed_at IS NULL AND expires_at < ?').bind(new Date(now.getTime() - 30 * 86400_000).toISOString()).run();
  }
  return { sent, failed, throttled };
}
