import { createHmac, timingSafeEqual } from 'node:crypto';
import { addDays, nyInstant } from '../../shared/time';
import type { Env } from '../env';
import { fail, newId, nowIso } from '../util';
import { boxConfigured, boxFileLink, findSubfolder, folderIdFromLink, uploadFile } from './box';
import { displayNumber, faxAudit, loadSettings, ORG, refLabel, sha256Hex, torontoDate, torontoDateTime, torontoHour, type FaxSettings } from './core';
import { notify, faxLink, memberEmail, recipients } from './notify';
import { applyPageOps, combine, confirmationPdf, countPages, coverSheet, type PageOp } from './pdf';
import { scanBytes, scannerConfigured, type ScanResult } from './scan';
import { INVALID_NUMBER, providerFor, simulated, type CarrierEvent, type FaxProvider } from './provider';

/**
 * The Fax Centre engine. Outgoing: validate → final PDF → record → queue → submit → carrier events (or a status
 * check) → delivered, retry or escalate → notify → Box. Incoming: verified webhook → stored event → fetch and store
 * the PDF → record → notify. Carrier events are stored first and processed after, so a duplicate or a crash never
 * loses or doubles anything.
 */

type Row = Record<string, any>;
const iso = (d = new Date()) => d.toISOString();
const minutesFromNow = (n: number, now = new Date()) => new Date(now.getTime() + n * 60_000).toISOString();

/* ---------------- Failure reasons ---------------- */
export type FailureCategory = 'busy' | 'no_answer' | 'network' | 'invalid_number' | 'partial' | 'unknown' | 'permanent';
export const CATEGORY_LABEL: Record<FailureCategory, string> = {
  busy: 'Busy', no_answer: 'No answer', network: 'Temporary network error', invalid_number: 'Invalid number',
  partial: 'Partial transmission', unknown: 'Unknown status', permanent: 'Permanent failure',
};
export const CATEGORY_ACTION: Record<FailureCategory, string> = {
  busy: 'Retried automatically', no_answer: 'Retried automatically', network: 'Retried automatically',
  invalid_number: 'Correct the number (Duplicate as draft) and send again', partial: 'Review what was received, then resend if needed',
  unknown: 'Confirm with the recipient before resending', permanent: 'Escalated to management',
};
const BUSY = ['user_busy'];
const NO_ANSWER = ['receiver_no_answer', 'receiver_no_response', 'fax_initial_communication_timeout'];
const NETWORK = ['receiver_call_dropped', 'receiver_communication_error', 'service_unavailable', 'destination_unreachable', 'fax_signaling_error', 'carrier_lost',
  'invalid_ecm_response_from_receiver', 'receiver_recovery_on_timer_expire', 'connection_channel_limit_exceeded', 'outbound_profile_channel_limit_exceeded',
  'user_channel_limit_exceeded', 'sender_call_dropped', 'sender_communication_error', 'file_download_failed'];
export function categorize(reason: string): FailureCategory {
  if (BUSY.includes(reason)) return 'busy';
  if (NO_ANSWER.includes(reason)) return 'no_answer';
  if (NETWORK.includes(reason)) return 'network';
  if (INVALID_NUMBER.includes(reason)) return 'invalid_number';
  return 'permanent';
}
const REASON_TEXT: Record<string, string> = {
  user_busy: 'The line was busy', receiver_no_answer: 'No answer', receiver_no_response: 'The receiving machine didn’t respond',
  fax_initial_communication_timeout: 'No fax machine answered', receiver_call_dropped: 'The call dropped', receiver_communication_error: 'Communication error with the receiving machine',
  receiver_unallocated_number: 'The number isn’t in service', destination_invalid: 'The number isn’t valid', receiver_invalid_number_format: 'The number format isn’t valid',
  receiver_decline: 'The receiving machine declined the fax', service_unavailable: 'Carrier service temporarily unavailable', file_download_failed: 'The carrier couldn’t fetch the document',
  outbound_profile_daily_spend_limit_exceeded: 'The carrier account’s daily spending limit was reached', account_disabled: 'The carrier account is disabled',
};
export const reasonText = (code: string) => (REASON_TEXT[code] ? `${REASON_TEXT[code]} (${code})` : code.replace(/_/g, ' '));
const retryMinutes = (s: FaxSettings, c: FailureCategory) => (c === 'busy' ? s.retryBusyMinutes : c === 'no_answer' ? s.retryNoAnswerMinutes : s.retryNetworkMinutes);

/* ---------------- Signed document links for the carrier ---------------- */
const MEDIA_TTL_SECONDS = 2 * 3600;
const mediaSig = (env: Env, docId: string, exp: number) => createHmac('sha256', env.FAX_MEDIA_SECRET || '').update(`${docId}.${exp}`).digest('base64url');
export function signedMediaUrl(env: Env, docId: string, now = Date.now()) {
  const exp = Math.floor(now / 1000) + MEDIA_TTL_SECONDS;
  return `${(env.PUBLIC_BASE_URL || '').replace(/\/$/, '')}/hooks/fax/media/${docId}?exp=${exp}&sig=${mediaSig(env, docId, exp)}`;
}
export function mediaLinkValid(env: Env, docId: string, exp: string, sig: string) {
  if (!env.FAX_MEDIA_SECRET || env.FAX_MEDIA_SECRET.length < 32 || !/^\d+$/.test(exp) || Number(exp) < Date.now() / 1000) return false;
  const want = Buffer.from(mediaSig(env, docId, Number(exp))), got = Buffer.from(sig || '');
  return want.length === got.length && timingSafeEqual(want, got);
}

/* ---------------- Building the fax PDF ---------------- */
/** The whole fax as it will be sent. `coverDate` is the date printed on the cover sheet (the scheduled time for a scheduled fax). */
export async function buildFaxPdf(env: Env, s: FaxSettings, fax: Row, coverDate: string = nowIso()) {
  const db = env.DB;
  const { results: docs } = await db.prepare("SELECT data, pages, page_ops FROM fax_documents WHERE fax_id = ? AND kind = 'upload' ORDER BY position, created_at").bind(fax.id).all<{ data: Uint8Array; pages: number; page_ops: string | null }>();
  const docPages = docs.reduce((n, d) => n + d.pages, 0);
  const parts: Uint8Array[] = [];
  if (fax.cover_sheet) {
    const [sender, matter, logo] = await Promise.all([
      db.prepare('SELECT name, title FROM members WHERE id = ?').bind(fax.sender_id ?? fax.created_by).first<Row>(),
      fax.matter_id ? db.prepare('SELECT file_number FROM matters WHERE id = ?').bind(fax.matter_id).first<string>('file_number') : null,
      db.prepare("SELECT data, content_type FROM fax_documents WHERE org = ? AND kind = 'logo' ORDER BY created_at DESC LIMIT 1").bind(ORG).first<Row>(),
    ]);
    parts.push(await coverSheet({
      settings: s, refNo: fax.ref_no, organization: fax.organization, attention: fax.attention, toNumber: fax.to_number, fromNumber: s.faxNumber,
      senderName: sender?.name ?? '', senderTitle: sender?.title ?? '', date: torontoDateTime(coverDate), totalPages: docPages + 1,
      subject: fax.subject, fileNo: matter ?? '', message: fax.message, urgent: !!fax.urgent, logo: logo ? { bytes: logo.data, type: logo.content_type } : null,
    }));
  }
  for (const d of docs) parts.push(await applyPageOps(d.data, d.page_ops ? (JSON.parse(d.page_ops) as PageOp[]) : null));
  return combine(parts);
}

/* ---------------- Carrier events ---------------- */
/** Store an event exactly as received. Returns false for a duplicate. */
export async function recordEvent(env: Env, provider: string, ev: CarrierEvent, raw: string) {
  if (!ev.eventId || !ev.type) return false;
  const r = await env.DB.prepare(`INSERT OR IGNORE INTO fax_events (id, provider, event_id, event_type, provider_ref, occurred_at, payload, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(newId(), provider, ev.eventId, ev.type, String(ev.payload.fax_id ?? '') || null, ev.occurredAt, raw.slice(0, 200_000), nowIso()).run();
  return r.meta.changes > 0;
}

function flushSimulated(env: Env) {
  if (env.FAX_PROVIDER !== 'simulated') return Promise.resolve();
  const batch = simulated.outbox.splice(0);
  return Promise.all(batch.map(ev => recordEvent(env, 'simulated', ev, JSON.stringify(ev))));
}

const MAX_EVENT_TRIES = 10;
export async function processEvents(env: Env, s: FaxSettings, p: FaxProvider) {
  const db = env.DB;
  const { results } = await db.prepare('SELECT * FROM fax_events WHERE processed_at IS NULL AND tries < ? ORDER BY received_at, occurred_at LIMIT 200').bind(MAX_EVENT_TRIES).all<Row>();
  let done = 0;
  for (const e of results) {
    try {
      const ev = p.name === e.provider ? p.parse(e.payload) : (JSON.parse(e.payload) as CarrierEvent);
      const faxId = String(ev.payload.direction ?? '') === 'inbound' || ev.type === 'fax.received'
        ? await applyInbound(env, s, p, ev, e)
        : await applyOutbound(env, s, ev);
      await db.prepare('UPDATE fax_events SET processed_at = ?, fax_id = COALESCE(?, fax_id), error = ? WHERE id = ?').bind(nowIso(), faxId ?? null, '', e.id).run();
      done++;
    } catch (err) {
      await db.prepare('UPDATE fax_events SET tries = tries + 1, error = ? WHERE id = ?').bind(String((err as Error).message).slice(0, 500), e.id).run();
    }
  }
  return done;
}

const FINAL = ['Delivered', 'Failed', 'Cancelled'];
class NotYet extends Error {}

async function applyOutbound(env: Env, s: FaxSettings, ev: CarrierEvent): Promise<string | null> {
  const db = env.DB, pl = ev.payload;
  const ref = String(pl.fax_id ?? '');
  let t = ref ? await db.prepare('SELECT * FROM fax_transmissions WHERE provider_ref = ?').bind(ref).first<Row>() : null;
  if (!t && pl.client_state) {
    // The event can beat the reply to our own request; the client state names the attempt.
    const state = Buffer.from(String(pl.client_state), 'base64').toString('utf8');
    const m = /^fax:([\w-]+):([\w-]+)$/.exec(state);
    if (m) {
      t = await db.prepare('SELECT * FROM fax_transmissions WHERE id = ? AND fax_id = ?').bind(m[2], m[1]).first<Row>();
      if (t && !t.provider_ref) await db.prepare('UPDATE fax_transmissions SET provider_ref = ? WHERE id = ?').bind(ref, t.id).run();
    }
  }
  if (!t) {
    if (ev.type === 'fax.queued' || ev.type === 'fax.media.processed' || ev.type === 'fax.sending.started') throw new NotYet('No matching fax yet.');
    throw new NotYet('No matching fax for this carrier event.');
  }
  const fax = await db.prepare('SELECT * FROM fax_records WHERE id = ?').bind(t.fax_id).first<Row>();
  if (!fax) return null;
  const at = ev.occurredAt ?? nowIso();
  const latest = t.attempt === fax.attempts;
  const transFinal = FINAL.includes(t.status);

  if (ev.type === 'fax.queued' || ev.type === 'fax.media.processed') {
    if (!transFinal && t.status !== 'Sending') await db.prepare("UPDATE fax_transmissions SET status = 'Queued', updated_at = ? WHERE id = ?").bind(nowIso(), t.id).run();
    return fax.id;
  }
  if (ev.type === 'fax.sending.started') {
    if (!transFinal) await db.prepare("UPDATE fax_transmissions SET status = 'Sending', started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ?").bind(at, nowIso(), t.id).run();
    return fax.id;
  }
  if (ev.type !== 'fax.delivered' && ev.type !== 'fax.failed') return fax.id;   // kept as evidence; nothing to change
  if (transFinal) return fax.id;                                                   // a later duplicate or contradiction: the first result stands

  const pages = pl.page_count == null ? null : Number(pl.page_count);
  const duration = pl.call_duration_secs == null ? null : Number(pl.call_duration_secs);
  if (ev.type === 'fax.delivered') {
    await db.prepare("UPDATE fax_transmissions SET status = 'Delivered', completed_at = ?, pages_sent = ?, duration_secs = ?, updated_at = ? WHERE id = ?").bind(at, pages, duration, nowIso(), t.id).run();
    if (!latest || !['Sending', 'Queued', 'Unknown', 'Retrying', 'Failed'].includes(fax.status)) return fax.id;
    if (pages !== null && pages < fax.pages) {
      const reason = `Only ${pages} of ${fax.pages} pages were confirmed as transmitted`;
      await setFailed(env, s, fax, 'partial', reason, at, pages);
      return fax.id;
    }
    await db.prepare(`UPDATE fax_records SET status = 'Delivered', completed_at = ?, pages_sent = ?, failure_reason = '', failure_category = '', next_retry_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ?`)
      .bind(at, pages, nowIso(), fax.id).run();
    await faxAudit(env, null, fax.id, 'Delivered', `Attempt ${t.attempt}; ${pages ?? '?'} pages; carrier ref ${ref}`);
    const r = await recipients(db, s);
    await notify(env, s, {
      key: `delivered:${fax.id}`, faxId: fax.id, kind: 'Delivered', to: [await memberEmail(db, fax.sender_id), ...r.management],
      subject: `Fax Delivered | ${pages ?? fax.pages} Pages | ${displayNumber(fax.to_number)}`, intro: `Fax ${refLabel(fax.ref_no)} was delivered.`,
      rows: [['Reference', refLabel(fax.ref_no)], ['To', `${fax.organization} (${displayNumber(fax.to_number)})`], ['Completed', torontoDateTime(at)], ['Pages', String(pages ?? 'not reported')], ['Attempts', String(t.attempt)]],
      link: faxLink(env, `fax/${fax.id}`),
    });
    return fax.id;
  }
  // fax.failed
  const reason = String(pl.failure_reason ?? '') || 'not reported';
  await db.prepare("UPDATE fax_transmissions SET status = 'Failed', failure_reason = ?, completed_at = ?, pages_sent = ?, duration_secs = ?, updated_at = ? WHERE id = ?")
    .bind(reason, at, pages, duration, nowIso(), t.id).run();
  if (!latest || !['Sending', 'Queued', 'Unknown'].includes(fax.status)) return fax.id;
  await setFailed(env, s, fax, categorize(reason), reasonText(reason), at, pages);
  return fax.id;
}

/** After a failed attempt: retry automatically when the reason allows and attempts remain, otherwise fail and tell people. */
async function setFailed(env: Env, s: FaxSettings, fax: Row, category: FailureCategory, reason: string, at: string, pagesSent: number | null) {
  const db = env.DB;
  const retryable = category === 'busy' || category === 'no_answer' || category === 'network';
  if (retryable && fax.attempts - 1 < s.maxAutoRetries) {
    const when = minutesFromNow(retryMinutes(s, category));
    await db.prepare(`UPDATE fax_records SET status = 'Retrying', failure_reason = ?, failure_category = ?, next_retry_at = ?, pages_sent = ?, updated_at = ?, rev = rev + 1 WHERE id = ?`)
      .bind(reason, category, when, pagesSent, nowIso(), fax.id).run();
    await faxAudit(env, null, fax.id, 'Retry scheduled', `${CATEGORY_LABEL[category]}: ${reason}; next attempt ${torontoDateTime(when)}`);
    return;
  }
  const escalate = category === 'permanent' || fax.attempts > 1;
  await db.prepare(`UPDATE fax_records SET status = 'Failed', failure_reason = ?, failure_category = ?, next_retry_at = NULL, completed_at = ?, pages_sent = ?,
      escalated_at = CASE WHEN ? THEN COALESCE(escalated_at, ?) ELSE escalated_at END, resolved_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ?`)
    .bind(reason, category, at, pagesSent, escalate ? 1 : 0, nowIso(), nowIso(), fax.id).run();
  await faxAudit(env, null, fax.id, 'Failed', `${CATEGORY_LABEL[category]}: ${reason}; after ${fax.attempts} attempt(s)`);
  const r = await recipients(db, s);
  await notify(env, s, {
    key: `failed:${fax.id}:${fax.attempts}`, faxId: fax.id, kind: 'Failed', to: [await memberEmail(db, fax.sender_id), ...r.management],
    subject: `Fax Failed${fax.attempts > 1 ? ' (final retry)' : ''} | ${fax.pages} Pages | ${displayNumber(fax.to_number)}`,
    intro: `Fax ${refLabel(fax.ref_no)} was not delivered. ${CATEGORY_ACTION[category]}.`,
    rows: [['Reference', refLabel(fax.ref_no)], ['To', `${fax.organization} (${displayNumber(fax.to_number)})`], ['Reason', `${CATEGORY_LABEL[category]}: ${reason}`], ['Attempts', String(fax.attempts)],
      ...(fax.deadline ? [['Deadline', fax.deadline.replace('T', ' ')] as [string, string]] : [])],
    link: faxLink(env, `fax/${fax.id}`),
  });
}

/* ---------------- Incoming faxes ---------------- */
/** The next reference number. Synchronous read-then-insert, so two faxes can't get the same number. */
export function nextRefSync(db: D1Database) {
  return (db.prepare('SELECT COALESCE(MAX(ref_no), 0) + 1 AS n FROM fax_records WHERE org = ?').bind(ORG).firstSync<number>('n') ?? 1) as number;
}

async function applyInbound(env: Env, s: FaxSettings, p: FaxProvider, ev: CarrierEvent, e: Row): Promise<string | null> {
  if (ev.type !== 'fax.received') return null;     // receiving.started etc. are kept as evidence only
  const db = env.DB, pl = ev.payload;
  const ref = String(pl.fax_id ?? '');
  const existing = await db.prepare("SELECT id FROM fax_records WHERE direction = 'in' AND provider = ? AND provider_ref = ?").bind(p.name, ref).first<string>('id');
  if (existing) return existing;
  let bytes: Uint8Array | null = null, docError = '';
  try { bytes = await p.download(env, String(pl.media_url ?? '')); }
  catch (err) {
    // The carrier's link lasts about ten minutes; keep trying each run until then, then record the fax without it.
    if (e.tries < MAX_EVENT_TRIES - 1) throw err;
    docError = `The document couldn’t be retrieved from the carrier (${(err as Error).message}). Download it from the carrier’s portal using carrier reference ${ref}.`;
  }
  const from = String(pl.from ?? ''), to = String(pl.to ?? '');
  const pages = bytes ? (await countPages(bytes)) || Number(pl.page_count ?? 0) : Number(pl.page_count ?? 0);
  const contact = from ? await db.prepare('SELECT id, organization FROM fax_contacts WHERE org = ? AND (fax = ? OR alt_fax = ?) ORDER BY last_verified DESC LIMIT 1').bind(ORG, from, from).first<Row>() : null;
  const id = newId(), docId = bytes ? newId() : null, t = nowIso(), receivedAt = ev.occurredAt ?? t;
  const hash = bytes ? await sha256Hex(bytes) : '';
  let scan: ScanResult = { status: '', detail: '' };
  if (bytes && scannerConfigured(env)) {
    try { scan = await scanBytes(env, bytes); }
    catch (err) { if (e.tries < MAX_EVENT_TRIES - 1) throw err; scan = { status: '', detail: `Not scanned: ${(err as Error).message}` }; }
  }
  const notes = [pl.partial_content ? 'The carrier marked this fax as only partly received.' : '', docError,
    scan.status === 'Infected' ? `The virus scanner flagged this fax (${scan.detail}). It is kept but can’t be opened or downloaded in Momentum. Management has been told.` : ''].filter(Boolean).join('\n');
  const refNo = nextRefSync(db);
  db.prepare(`INSERT INTO fax_records (id, org, ref_no, direction, status, from_number, to_number, organization, contact_id, pages, pages_sent, final_doc_id, final_hash, provider, provider_ref,
      notes, received_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, 'in', 'Received', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, ORG, refNo, from, to, contact?.organization ?? '', contact?.id ?? null, pages, pages, docId, hash, p.name, ref, notes, receivedAt, receivedAt, t, t).exec();
  if (bytes && docId) {
    await db.prepare(`INSERT INTO fax_documents (id, org, fax_id, kind, file_name, content_type, size, pages, source_pages, source_type, sha256, data, scan_status, scan_detail, created_at) VALUES (?, ?, ?, 'inbound', ?, 'application/pdf', ?, ?, ?, 'pdf', ?, ?, ?, ?, ?)`)
      .bind(docId, ORG, id, `Fax_IN_${refLabel(refNo)}.pdf`, bytes.length, pages, pages, hash, bytes, scan.status, scan.detail, t).run();
  }
  await faxAudit(env, null, id, 'Received', `From ${displayNumber(from)}; ${pages} pages; carrier ref ${ref}${docError ? '; document missing' : ''}${scan.status ? `; virus scan: ${scan.status}` : ''}`);
  if (scan.status === 'Infected') await faxAudit(env, null, id, 'Virus found', scan.detail);
  const r = await recipients(db, s);
  await notify(env, s, {
    key: `received:${id}`, faxId: id, kind: 'Received', to: [...r.intake, ...r.management],
    subject: `Incoming Fax Received | ${pages} Pages | ${displayNumber(from) || 'Unknown number'}`, intro: 'A fax has arrived and needs to be reviewed and assigned.',
    rows: [['Received', torontoDateTime(receivedAt)], ['From', `${contact?.organization ? `${contact.organization} ` : ''}${displayNumber(from) || 'Number withheld'}`], ['Pages', String(pages)], ['Reference', refLabel(refNo)],
      ['Status', scan.status === 'Infected' ? 'Flagged by the virus scanner: don’t open it outside Momentum' : docError ? 'Received, document missing' : 'Unassigned']],
    link: faxLink(env, `fax/${id}`), linkLabel: 'Review in Momentum',
  });
  return id;
}

/* ---------------- Sending ---------------- */
/**
 * Submit one queued (or due-for-retry) fax. The status change claims it, so the same attempt can never be submitted twice.
 * `requestedBy` is the person who sent or retried it; null for an automatic retry.
 */
export async function submitOne(env: Env, s: FaxSettings, p: FaxProvider, faxId: string, requestedBy: string | null, now = new Date()) {
  const db = env.DB, t = iso(now);
  const claimed = await db.prepare(`UPDATE fax_records SET status = 'Sending', attempts = attempts + 1, next_retry_at = NULL, submitted_at = COALESCE(submitted_at, ?), updated_at = ?, rev = rev + 1
    WHERE id = ? AND ((status = 'Queued' AND (scheduled_at IS NULL OR scheduled_at <= ?4)) OR (status = 'Retrying' AND next_retry_at <= ?4))`).bind(t, t, faxId, t).run();
  if (!claimed.meta.changes) return false;
  const fax = (await db.prepare('SELECT * FROM fax_records WHERE id = ?').bind(faxId).first<Row>())!;
  const transId = newId();
  await db.prepare(`INSERT INTO fax_transmissions (id, fax_id, attempt, provider, status, requested_by, submitted_at, updated_at) VALUES (?, ?, ?, ?, 'Submitting', ?, ?, ?)`)
    .bind(transId, faxId, fax.attempts, p.name, requestedBy, t, t).run();
  const res = await p.send(env, {
    to: fax.to_number, from: fax.from_number, mediaUrl: signedMediaUrl(env, fax.final_doc_id, now.getTime()), clientState: `fax:${faxId}:${transId}`,
    webhookUrl: `${(env.PUBLIC_BASE_URL || '').replace(/\/$/, '')}/hooks/fax/${p.name}`, displayName: s.senderName, pages: fax.pages,
  });
  const u = nowIso();
  if (res.ok) {
    await db.batch([
      db.prepare("UPDATE fax_transmissions SET provider_ref = ?, status = CASE WHEN status = 'Submitting' THEN 'Queued' ELSE status END, updated_at = ? WHERE id = ?").bind(res.ref, u, transId),
      db.prepare('UPDATE fax_records SET provider = ?, provider_ref = ?, updated_at = ? WHERE id = ?').bind(p.name, res.ref, u, faxId),
    ]);
    await faxAudit(env, requestedBy, faxId, 'Submitted to carrier', `Attempt ${fax.attempts}; carrier ref ${res.ref}`);
  } else if (res.refused) {
    await db.prepare("UPDATE fax_transmissions SET status = 'Failed', failure_reason = ?, completed_at = ?, updated_at = ? WHERE id = ?").bind(`Refused: ${res.error}`.slice(0, 500), u, u, transId).run();
    await faxAudit(env, requestedBy, faxId, 'Refused by carrier', res.error);
    await setFailed(env, s, fax, res.invalidNumber ? 'invalid_number' : res.retry ? 'network' : 'permanent', `Refused by the carrier: ${res.error}`, u, 0);
  } else {
    await markUnknown(env, s, fax, transId, res.error);
  }
  return true;
}

async function markUnknown(env: Env, s: FaxSettings, fax: Row, transId: string, why: string) {
  const db = env.DB, u = nowIso();
  await db.prepare("UPDATE fax_transmissions SET status = 'Unknown', failure_reason = ?, updated_at = ? WHERE id = ? AND status NOT IN ('Delivered', 'Failed', 'Cancelled')").bind(why.slice(0, 500), u, transId).run();
  const changed = await db.prepare(`UPDATE fax_records SET status = 'Unknown', failure_category = 'unknown', failure_reason = ?, resolved_at = NULL, updated_at = ?, rev = rev + 1
    WHERE id = ? AND status IN ('Sending', 'Queued')`).bind(`Delivery not confirmed: ${why}`.slice(0, 500), u, fax.id).run();
  if (!changed.meta.changes) return;
  await faxAudit(env, null, fax.id, 'Status unknown', why);
  const r = await recipients(db, s);
  await notify(env, s, {
    key: `unknown:${fax.id}:${fax.attempts}`, faxId: fax.id, kind: 'Unknown', to: [await memberEmail(db, fax.sender_id), ...r.management],
    subject: `Fax Status Unknown | ${fax.pages} Pages | ${displayNumber(fax.to_number)}`,
    intro: `Momentum couldn’t confirm whether fax ${refLabel(fax.ref_no)} was delivered. Check with the recipient (or the carrier portal) before sending it again, so they don’t get it twice.`,
    rows: [['Reference', refLabel(fax.ref_no)], ['To', `${fax.organization} (${displayNumber(fax.to_number)})`], ['Why', why]],
    link: faxLink(env, `fax/${fax.id}`),
  });
}

/** Ask the carrier about faxes with no result after a while; a fax still unanswered after twice that long becomes Unknown. */
async function reconcile(env: Env, s: FaxSettings, p: FaxProvider, now: Date) {
  const db = env.DB;
  const check = iso(new Date(now.getTime() - s.statusCheckMinutes * 60_000));
  const giveUp = iso(new Date(now.getTime() - 2 * s.statusCheckMinutes * 60_000));
  const { results } = await db.prepare(`SELECT t.*, f.status AS fax_status FROM fax_transmissions t JOIN fax_records f ON f.id = t.fax_id
    WHERE t.status IN ('Submitting', 'Queued', 'Sending') AND t.submitted_at <= ? LIMIT 50`).bind(check).all<Row>();
  for (const t of results) {
    const fax = (await db.prepare('SELECT * FROM fax_records WHERE id = ?').bind(t.fax_id).first<Row>())!;
    if (!t.provider_ref) { if (t.submitted_at <= giveUp || t.status === 'Submitting') await markUnknown(env, s, fax, t.id, 'Momentum stopped while submitting this fax, so the carrier’s answer was never recorded.'); continue; }
    const look = await p.lookup(env, t.provider_ref);
    if (look?.found && (look.status === 'delivered' || look.status === 'failed')) {
      const ev: CarrierEvent = { eventId: `status-check:${t.provider_ref}:${look.status}`, type: `fax.${look.status}`, occurredAt: nowIso(),
        payload: { fax_id: t.provider_ref, direction: 'outbound', status: look.status, failure_reason: look.failureReason || undefined, page_count: look.pages, call_duration_secs: look.duration, source: 'status check' } };
      await recordEvent(env, p.name, ev, JSON.stringify(ev));
      continue;
    }
    if (t.submitted_at <= giveUp) await markUnknown(env, s, fax, t.id, look === null ? 'The carrier couldn’t be reached to check the status.' : !look.found ? 'The carrier has no record of this fax.' : `No result from the carrier after ${2 * s.statusCheckMinutes} minutes (last status: ${look.status}).`);
  }
}

/* ---------------- Box filing ---------------- */
const slug = (s: string) => (s || 'Unknown').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 40) || 'Unknown';
export function boxNames(fax: Row) {
  const date = torontoDate(fax.completed_at || fax.received_at || fax.submitted_at || fax.created_at);
  const ref = refLabel(fax.ref_no);
  return { doc: `${date}_Fax_${fax.direction === 'in' ? 'IN' : 'OUT'}_${slug(fax.organization)}_${ref}.pdf`, confirmation: `${date}_Fax_Confirmation_${ref}.pdf` };
}

export async function buildConfirmation(env: Env, s: FaxSettings, fax: Row) {
  const db = env.DB;
  const [{ results: attempts }, person, matter] = await Promise.all([
    db.prepare('SELECT t.*, m.name AS requested_name FROM fax_transmissions t LEFT JOIN members m ON m.id = t.requested_by WHERE t.fax_id = ? ORDER BY attempt').bind(fax.id).all<Row>(),
    db.prepare('SELECT name FROM members WHERE id = ?').bind(fax.direction === 'out' ? fax.sender_id : fax.assigned_id).first<string>('name'),
    fax.matter_id ? db.prepare('SELECT file_number FROM matters WHERE id = ?').bind(fax.matter_id).first<string>('file_number') : null,
  ]);
  const result = fax.direction === 'in' ? 'Received' : fax.status === 'Delivered' ? 'Delivered' : fax.status === 'Failed' ? `Not delivered (${CATEGORY_LABEL[fax.failure_category as FailureCategory] ?? 'failed'}: ${fax.failure_reason})` : `Not confirmed (${fax.status})`;
  return confirmationPdf({
    settings: s, refNo: fax.ref_no, direction: fax.direction, status: fax.status, result, organization: fax.organization, attention: fax.attention,
    fromNumber: fax.from_number, toNumber: fax.to_number, senderName: person ?? '', subject: fax.subject, fileNo: matter ?? '', pagesExpected: fax.pages, finalHash: fax.final_hash,
    attempts: attempts.map(a => ({ attempt: a.attempt, providerRef: a.provider_ref, status: a.status, submittedAt: a.submitted_at, startedAt: a.started_at, completedAt: a.completed_at,
      pagesSent: a.pages_sent, durationSecs: a.duration_secs, failureReason: a.failure_reason, requestedBy: a.requested_name ?? '' })),
    generatedAt: nowIso(),
  });
}

/** File the fax (and, for outgoing faxes, its confirmation) in the matter's correspondence folder in Box. */
export async function fileInBox(env: Env, s: FaxSettings, faxId: string, actorId: string | null) {
  const db = env.DB;
  const fax = await db.prepare('SELECT * FROM fax_records WHERE id = ?').bind(faxId).first<Row>();
  if (!fax) fail(404, 'Fax not found.');
  if (!boxConfigured(env)) fail(400, 'Box filing isn’t connected yet. File it in Box yourself and paste the Box link instead.');
  if (!fax!.matter_id) fail(400, 'Choose the matter first.');
  if (!fax!.final_doc_id) fail(400, 'There’s no document to file.');
  if (fax!.direction === 'out' && !['Delivered', 'Failed', 'Cancelled'].includes(fax!.status)) fail(400, 'File it once the fax has a final result.');
  await db.prepare("UPDATE fax_records SET box_status = 'Pending', box_attempts = box_attempts + 1, box_error = '', updated_at = ? WHERE id = ?").bind(nowIso(), faxId).run();
  try {
    const link = await db.prepare('SELECT box_link FROM matters WHERE id = ?').bind(fax!.matter_id).first<string>('box_link');
    const parent = folderIdFromLink(link ?? '');
    if (!parent) throw new Error('The matter has no Box folder link. Add it on the matter (Client directory › Edit matter).');
    const folder = await findSubfolder(env, parent, s.boxFolderName);
    if (!folder) throw new Error(`There’s no “${s.boxFolderName}” folder in the matter’s Box folder.`);
    const names = boxNames(fax!);
    const doc = await db.prepare('SELECT data FROM fax_documents WHERE id = ?').bind(fax!.final_doc_id).first<Uint8Array>('data');
    const fileId = fax!.box_file_id || await uploadFile(env, folder, names.doc, doc!);
    await db.prepare('UPDATE fax_records SET box_file_id = ? WHERE id = ?').bind(fileId, faxId).run();
    let confId = fax!.box_confirmation_id;
    if (fax!.direction === 'out' && !confId) confId = await uploadFile(env, folder, names.confirmation, await buildConfirmation(env, s, fax!));
    await db.prepare("UPDATE fax_records SET box_status = 'Filed', box_confirmation_id = ?, box_link = ?, box_error = '', updated_at = ?, rev = rev + 1 WHERE id = ?")
      .bind(confId ?? '', boxFileLink(fileId), nowIso(), faxId).run();
    await faxAudit(env, actorId, faxId, 'Filed in Box', `${names.doc} (Box file ${fileId})${confId ? `; confirmation ${confId}` : ''}`);
    return { ok: true as const };
  } catch (err) {
    const msg = (err as Error).message.slice(0, 500);
    await db.prepare("UPDATE fax_records SET box_status = 'Failed', box_error = ?, updated_at = ?, rev = rev + 1 WHERE id = ?").bind(msg, nowIso(), faxId).run();
    await faxAudit(env, actorId, faxId, 'Box filing failed', msg);
    const r = await recipients(db, s);
    await notify(env, s, { key: `box-failed:${faxId}:${fax!.box_attempts + 1}`, faxId, kind: 'Box filing failed', to: [await memberEmail(db, actorId), ...r.management],
      subject: `Fax Box Filing Failed | ${refLabel(fax!.ref_no)}`, intro: `Fax ${refLabel(fax!.ref_no)} couldn’t be filed in Box. It is kept safely in Momentum until it is filed.`, rows: [['Problem', msg]], link: faxLink(env, `fax/${faxId}`) });
    return { ok: false as const, error: msg };
  }
}

/* ---------------- Reports ---------------- */
/** UTC bounds of Toronto calendar days [from, to] (Toronto and New York share daylight-saving rules). */
export const dayBounds = (from: string, to: string) => ({ start: nyInstant(from).toISOString(), end: nyInstant(addDays(to, 1)).toISOString() });

export async function reportData(db: D1Database, s: FaxSettings, from: string, to: string) {
  const { start, end } = dayBounds(from, to);
  const one = <T = Row>(sql: string, ...b: unknown[]) => db.prepare(sql).bind(...b).first<T>();
  const [inbound, outbound, transmissions, pending, people, log] = await Promise.all([
    one(`SELECT COUNT(*) AS received, COALESCE(SUM(pages), 0) AS pages, AVG(CASE WHEN processed_at IS NOT NULL THEN (julianday(processed_at) - julianday(received_at)) * 24 END) AS avg_hours
      FROM fax_records WHERE org = ? AND direction = 'in' AND received_at >= ? AND received_at < ?`, ORG, start, end),
    one(`SELECT SUM(status = 'Delivered') AS delivered, SUM(status = 'Failed') AS failed, SUM(status = 'Unknown') AS unknown FROM fax_records
      WHERE org = ? AND direction = 'out' AND status <> 'Draft' AND COALESCE(completed_at, submitted_at) >= ? AND COALESCE(completed_at, submitted_at) < ?`, ORG, start, end),
    one(`SELECT COUNT(*) AS attempts, SUM(t.attempt > 1) AS retries, COALESCE(SUM(t.pages_sent), 0) AS pages FROM fax_transmissions t JOIN fax_records f ON f.id = t.fax_id
      WHERE f.org = ? AND t.submitted_at >= ? AND t.submitted_at < ?`, ORG, start, end),
    one(`SELECT SUM(direction = 'in' AND status = 'Received' AND assigned_id IS NULL AND processed_at IS NULL) AS unassigned,
      SUM(direction = 'out' AND status IN ('Failed', 'Unknown') AND resolved_at IS NULL) AS unresolved FROM fax_records WHERE org = ?`, ORG),
    db.prepare(`SELECT m.id, m.name,
        (SELECT COUNT(*) FROM fax_records f WHERE f.sender_id = m.id AND f.direction = 'out' AND f.submitted_at >= ?1 AND f.submitted_at < ?2) AS sent,
        (SELECT COUNT(*) FROM fax_records f WHERE f.sender_id = m.id AND f.status = 'Delivered' AND f.completed_at >= ?1 AND f.completed_at < ?2) AS delivered,
        (SELECT COUNT(*) FROM fax_records f WHERE f.sender_id = m.id AND f.status IN ('Failed', 'Unknown') AND COALESCE(f.completed_at, f.submitted_at) >= ?1 AND COALESCE(f.completed_at, f.submitted_at) < ?2) AS failed,
        (SELECT COALESCE(SUM(t.pages_sent), 0) FROM fax_transmissions t JOIN fax_records f ON f.id = t.fax_id WHERE f.sender_id = m.id AND t.submitted_at >= ?1 AND t.submitted_at < ?2) AS pages,
        (SELECT COUNT(*) FROM fax_records f WHERE f.assigned_id = m.id AND f.direction = 'in' AND f.received_at >= ?1 AND f.received_at < ?2) AS assigned,
        (SELECT COUNT(*) FROM fax_records f WHERE f.processed_by = m.id AND f.processed_at >= ?1 AND f.processed_at < ?2) AS processed
      FROM members m WHERE EXISTS (SELECT 1 FROM fax_records f WHERE (f.sender_id = m.id OR f.assigned_id = m.id OR f.processed_by = m.id)) ORDER BY m.name`).bind(start, end).all<Row>(),
    db.prepare(`SELECT f.id, f.ref_no, f.direction, f.status, f.from_number, f.to_number, f.organization, f.subject, f.pages, f.pages_sent, f.attempts, f.failure_reason,
        f.submitted_at, f.completed_at, f.received_at, f.processed_at, f.box_status, s.name AS sender_name, a.name AS assigned_name, mt.file_number,
        CASE WHEN f.direction = 'in' AND f.processed_at IS NULL THEN CASE WHEN f.assigned_id IS NULL THEN 'Assign' ELSE 'Process' END
             WHEN f.direction = 'out' AND f.status IN ('Failed', 'Unknown') AND f.resolved_at IS NULL THEN 'Resolve failure' ELSE '' END AS outstanding
      FROM fax_records f LEFT JOIN members s ON s.id = f.sender_id LEFT JOIN members a ON a.id = f.assigned_id LEFT JOIN matters mt ON mt.id = f.matter_id
      WHERE f.org = ? AND f.status <> 'Draft' AND COALESCE(f.received_at, f.submitted_at, f.created_at) >= ? AND COALESCE(f.received_at, f.submitted_at, f.created_at) < ?
      ORDER BY COALESCE(f.received_at, f.submitted_at, f.created_at)`).bind(ORG, start, end).all<Row>(),
  ]);
  const pagesIn = Number(inbound?.pages ?? 0), pagesOut = Number(transmissions?.pages ?? 0);
  const months = monthsSpanned(from, to);
  return {
    from, to,
    totals: {
      received: Number(inbound?.received ?? 0), pagesIn, delivered: Number(outbound?.delivered ?? 0), failed: Number(outbound?.failed ?? 0) + Number(outbound?.unknown ?? 0),
      attempts: Number(transmissions?.attempts ?? 0), retries: Number(transmissions?.retries ?? 0), pagesOut,
      unassigned: Number(pending?.unassigned ?? 0), unresolvedFailures: Number(pending?.unresolved ?? 0),
      avgProcessingHours: inbound?.avg_hours == null ? null : Math.round(Number(inbound.avg_hours) * 10) / 10,
      estCostUsd: Math.round(((pagesIn + pagesOut) * s.costPerPageUsd + months * s.numberMonthlyUsd) * 100) / 100,
    },
    people: people.results, log: log.results,
  };
}
const monthsSpanned = (from: string, to: string) => (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;
export const monthStart = (date: string) => date.slice(0, 8) + '01';
const prevMonth = (date: string) => { const d = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 2, 1)); return d.toISOString().slice(0, 7); };
const lastDay = (ym: string) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).toISOString().slice(0, 10);

async function scheduledReports(env: Env, s: FaxSettings, now: Date) {
  const today = torontoDate(now);
  if (torontoHour(now) < s.dailyReportHour) return;
  const r = await recipients(env.DB, s);
  const summaryRows = (d: Awaited<ReturnType<typeof reportData>>): [string, string][] => [
    ['Received', `${d.totals.received} (${d.totals.pagesIn} pages)`], ['Delivered', String(d.totals.delivered)], ['Failed or unconfirmed', String(d.totals.failed)],
    ['Pages sent', String(d.totals.pagesOut)], ['Retries', String(d.totals.retries)], ['Unassigned now', String(d.totals.unassigned)], ['Unresolved failures now', String(d.totals.unresolvedFailures)],
  ];
  if (s.dailyReport) {
    const day = addDays(today, -1);
    const d = await reportData(env.DB, s, day, day);
    await notify(env, s, {
      key: `daily:${day}`, kind: 'Daily report', to: r.management, subject: `Fax Centre Daily Report | ${day}`,
      intro: `Fax activity for ${day} (Toronto time).`, rows: summaryRows(d),
      table: { head: ['Employee', 'Sent', 'Delivered', 'Failed', 'Pages', 'Assigned', 'Processed'], rows: d.people.map(p => [p.name, p.sent, p.delivered, p.failed, p.pages, p.assigned, p.processed].map(String)) },
      link: faxLink(env, `fax-reports/${day}/${day}`), linkLabel: 'Open the detailed log',
    });
  }
  if (s.monthlyReport && today.slice(8) === '01') {
    const ym = prevMonth(today), from = `${ym}-01`, to = lastDay(ym);
    const d = await reportData(env.DB, s, from, to);
    await notify(env, s, {
      key: `monthly:${ym}`, kind: 'Monthly report', to: r.management, subject: `Fax Centre Monthly Report | ${ym}`,
      intro: `Fax volumes, usage and estimated cost for ${ym}.`,
      rows: [...summaryRows(d), ['Average time to process an incoming fax', d.totals.avgProcessingHours === null ? '—' : `${d.totals.avgProcessingHours} hours`], ['Estimated cost (USD)', `$${d.totals.estCostUsd.toFixed(2)} (estimate; check the carrier invoice)`]],
      table: { head: ['Employee', 'Sent', 'Delivered', 'Failed', 'Pages', 'Assigned', 'Processed'], rows: d.people.map(p => [p.name, p.sent, p.delivered, p.failed, p.pages, p.assigned, p.processed].map(String)) },
      link: faxLink(env, `fax-reports/${from}/${to}`), linkLabel: 'Open the report',
    });
  }
}

/** Estimated spend this month; alerts management once per threshold. Service is never switched off. */
export async function monthSpend(db: D1Database, s: FaxSettings, now = new Date()) {
  const today = torontoDate(now);
  const { start } = dayBounds(monthStart(today), today);
  const pages = await db.prepare(`SELECT
      (SELECT COALESCE(SUM(pages), 0) FROM fax_records WHERE org = ?1 AND direction = 'in' AND received_at >= ?2) +
      (SELECT COALESCE(SUM(t.pages_sent), 0) FROM fax_transmissions t JOIN fax_records f ON f.id = t.fax_id WHERE f.org = ?1 AND t.submitted_at >= ?2) AS pages`).bind(ORG, start).first<number>('pages');
  return { month: today.slice(0, 7), pages: Number(pages ?? 0), usd: Math.round((Number(pages ?? 0) * s.costPerPageUsd + s.numberMonthlyUsd) * 100) / 100 };
}
async function spendAlerts(env: Env, s: FaxSettings, now: Date) {
  const m = await monthSpend(env.DB, s, now);
  const r = await recipients(env.DB, s);
  for (const t of s.spendAlertsUsd) if (m.usd >= t)
    await notify(env, s, { key: `spend:${m.month}:${t}`, kind: 'Spending alert', to: r.management, subject: `Fax Centre Spending Alert | US$${t} reached`,
      intro: `Estimated fax spending for ${m.month} has reached US$${m.usd.toFixed(2)} (${m.pages} pages plus the number rental). Faxing continues normally; this is just a heads-up.`, link: faxLink(env, 'fax-reports'), linkLabel: 'Open reports' });
}

async function reminders(env: Env, s: FaxSettings, now: Date) {
  const db = env.DB, r = await recipients(db, s);
  if (s.unassignedReminderHours > 0) {
    const cutoff = iso(new Date(now.getTime() - s.unassignedReminderHours * 3_600_000));
    const { results } = await db.prepare("SELECT * FROM fax_records WHERE org = ? AND direction = 'in' AND status = 'Received' AND assigned_id IS NULL AND processed_at IS NULL AND received_at <= ?").bind(ORG, cutoff).all<Row>();
    for (const f of results) {
      const n = Math.floor((now.getTime() - Date.parse(f.received_at)) / (s.unassignedReminderHours * 3_600_000));
      await notify(env, s, { key: `unassigned:${f.id}:${n}`, faxId: f.id, kind: 'Unassigned reminder', to: [...r.intake, ...r.management],
        subject: `Reminder: Unassigned Fax | ${f.pages} Pages | ${displayNumber(f.from_number) || 'Unknown number'}`, intro: `Fax ${refLabel(f.ref_no)} has been waiting since ${torontoDateTime(f.received_at)} and isn’t assigned to anyone yet.`, link: faxLink(env, `fax/${f.id}`) });
    }
  }
  // Deadlines: escalate an outgoing fax that isn't confirmed delivered by its deadline (Toronto time).
  const { results: due } = await db.prepare("SELECT * FROM fax_records WHERE org = ? AND direction = 'out' AND deadline <> '' AND escalated_at IS NULL AND status NOT IN ('Delivered', 'Cancelled', 'Draft')").bind(ORG).all<Row>();
  for (const f of due) {
    const [d, hm = '17:00'] = String(f.deadline).split('T');
    if (nyInstant(d, Number(hm.slice(0, 2)), Number(hm.slice(3, 5))).getTime() > now.getTime()) continue;
    await db.prepare('UPDATE fax_records SET escalated_at = ?, updated_at = ? WHERE id = ?').bind(nowIso(), nowIso(), f.id).run();
    await faxAudit(env, null, f.id, 'Escalated', `Not confirmed delivered by the deadline ${f.deadline.replace('T', ' ')}`);
    await notify(env, s, { key: `deadline:${f.id}`, faxId: f.id, kind: 'Deadline escalation', to: [await memberEmail(db, f.sender_id), ...r.management],
      subject: `Fax Not Confirmed by Deadline | ${refLabel(f.ref_no)} | ${displayNumber(f.to_number)}`,
      intro: `Fax ${refLabel(f.ref_no)} to ${f.organization} wasn’t confirmed delivered by its deadline (${f.deadline.replace('T', ' ')}). Current status: ${f.status}.`, link: faxLink(env, `fax/${f.id}`) });
  }
}

/* ---------------- The scheduler ---------------- */
type RunResult = { events: number; submitted: number };
let running: Promise<RunResult> | null = null;
/**
 * One pass: carrier events, due submissions and retries, status checks, Box retries, reminders and reports.
 * Runs every minute from the server, and right after a send or a webhook. Overlapping calls share one run.
 */
export function runFaxScheduler(env: Env, now = new Date()): Promise<RunResult> {
  if (running) return running;
  running = (async () => {
    const s = await loadSettings(env.DB);
    const p = providerFor(env);
    const out = { events: 0, submitted: 0 };
    if (p) {
      await flushSimulated(env);
      out.events += await processEvents(env, s, p);
      const { results } = await env.DB.prepare(`SELECT id, status, sender_id FROM fax_records WHERE org = ?1 AND ((status = 'Queued' AND (scheduled_at IS NULL OR scheduled_at <= ?2)) OR (status = 'Retrying' AND next_retry_at <= ?2)) ORDER BY COALESCE(scheduled_at, submitted_at) LIMIT 20`).bind(ORG, iso(now)).all<Row>();
      for (const f of results) if (await submitOne(env, s, p, f.id, f.status === 'Queued' ? f.sender_id : null, now)) out.submitted++;
      await flushSimulated(env);
      out.events += await processEvents(env, s, p);
      await reconcile(env, s, p, now);
      await flushSimulated(env);
      out.events += await processEvents(env, s, p);
    }
    if (boxConfigured(env)) {
      const { results } = await env.DB.prepare("SELECT id FROM fax_records WHERE org = ? AND box_status = 'Failed' AND box_attempts < 3 AND updated_at <= ?").bind(ORG, iso(new Date(now.getTime() - 15 * 60_000))).all<Row>();
      for (const f of results) await fileInBox(env, s, f.id, null).catch(() => undefined);
    }
    await reminders(env, s, now);
    await spendAlerts(env, s, now);
    await scheduledReports(env, s, now);
    return out;
  })().finally(() => { running = null; });
  return running;
}
