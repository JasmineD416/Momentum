import { providerReady, sendNotice } from '../email/mail';
import type { Env } from '../env';
import { caseTypeFor } from '../routes/webintake';
import { businessDate, newId, nowIso } from '../util';
import { getCall, lineName, logAttempt, matchCaller, type CallRow } from './engine';
import { matchDigits, normalizeNumber } from './routing';
import { loadPhoneSettings, type PhoneSettings } from './settings';

/**
 * Phase 2: a caller with no matching PNC or client who leaves a voicemail, hangs up before anyone answers, or leaves a
 * message with the after-hours AI agent becomes a New PNC assigned to intake. Answered calls from unknown numbers never
 * do (they may be vendors, other lawyers or existing contacts): they wait in "Unmatched calls" for staff to decide.
 * Missed calls, voicemails and AI messages alert the intake person in the attention centre and by email.
 */

export type Ai = Partial<Record<'caller_name' | 'callback_number' | 'email' | 'location' | 'matter_type' | 'details' | 'best_time' | 'urgent', string>>;
export const parseAi = (s: string | null): Ai | null => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
export const displayNumber = (n: string) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(n); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : n; };
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Caller ID names that aren't a person's name. */
const GENERIC_CNAM = /^(wireless caller|unknown|unavailable|anonymous|private|restricted|toll free|cell phone|[A-Z ]{0,3}|[\d\s+().-]+|[a-z]+,? ?[a-z]{2})$/i;

export async function intakeMemberId(env: Env, s: Pick<PhoneSettings, 'people' | 'intakePerson'>) {
  const id = s.people.find(p => p.key === s.intakePerson)?.memberId;
  if (!id) return null;
  return (await env.DB.prepare('SELECT id FROM members WHERE id = ? AND active = 1').bind(id).first<string>('id')) ?? null;
}

const ORIGIN: Record<string, string> = { missed: 'missed call', voicemail: 'voicemail', ai: 'after-hours AI agent message' };

/** Creates the PNC for an unknown caller, if this call should have one. Returns true when it did. */
export async function createPncFromCall(env: Env, call: CallRow, s: PhoneSettings) {
  const origin = ORIGIN[call.outcome ?? ''];
  if (!origin || call.pnc_id || call.client_id || call.pnc_created) return false;
  const ai = parseAi(call.ai_message);
  if (call.outcome === 'ai' && !ai) return false;   // an after-hours call becomes a PNC only once the agent has taken a message
  const cb = normalizeNumber(ai?.callback_number), callback = matchDigits(cb) ? cb : '';
  const number = matchDigits(call.from_number) ? call.from_number : callback;
  if (!number && !ai?.caller_name) return false;      // a blocked number with no message: nothing to call back
  // Someone may have added this caller (or another call created their PNC) since the call came in.
  const again = await matchCaller(env, number);
  if (again.pncId || again.clientId) {
    await env.DB.prepare('UPDATE calls SET pnc_id = ?, client_id = ? WHERE id = ?').bind(again.pncId, again.clientId, call.id).run();
    return false;
  }
  // No follow-up date: the call itself stays in intake's attention centre until it's handled, so there is one reminder, not two.
  const db = env.DB, t = nowIso(), today = businessDate(), id = newId();
  const line = lineName(s, call.line);
  const cnam = call.caller_name && !GENERIC_CNAM.test(call.caller_name.trim()) ? call.caller_name.trim() : '';
  const name = (ai?.caller_name || cnam || `Caller ${displayNumber(number) || 'with no number'}`).slice(0, 160);
  const email = ai?.email && EMAIL.test(ai.email) ? ai.email : '';
  const summary = ai
    ? [ai.details, '', `From the after-hours AI agent on ${line}.`, ai.location && `Province / state: ${ai.location}`, ai.best_time && `Best time to call back: ${ai.best_time}`,
        ai.urgent && `Urgent?: ${ai.urgent}`, ai.matter_type && `Type of matter: ${ai.matter_type}`, ai.email && !email && `Email as given: ${ai.email}`,
        callback && callback !== call.from_number && `Called from ${displayNumber(call.from_number) || 'a blocked number'}`].filter(x => x !== false && x !== undefined && x !== null).join('\n').trim()
    : call.outcome === 'voicemail' ? `Left a voicemail on ${line}. Listen from the Calls list on this PNC.`
    : `Called ${line} and hung up before anyone answered.`;
  const data = {
    firstContact: today, contactMethod: 'Phone', contactMethodOther: '', intakeStaffId: null, source: '',
    createdFrom: `Phone: ${origin} on ${line}`, summary: summary.slice(0, 4000), jurisdiction: (ai?.location ?? '').slice(0, 120),
  };
  const urgent = /^(y|yes|true|urgent)/i.test(ai?.urgent ?? '');
  await db.batch([
    db.prepare(`INSERT INTO pncs (id, name, email, phone, status, urgency, case_type, assigned_staff_id, next_action, follow_up, data, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'New', ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
      .bind(id, name, email, displayNumber(number), urgent ? 'Urgent' : 'Normal', ai?.matter_type ? caseTypeFor(ai.matter_type) : '', await intakeMemberId(env, s),
        call.outcome === 'voicemail' ? 'Call back: listen to the voicemail first' : 'Call back', '', JSON.stringify(data), t, t),
    db.prepare('UPDATE calls SET pnc_id = ?, pnc_created = 1 WHERE id = ?').bind(id, call.id),
    db.prepare("INSERT INTO audit (id, at, actor_id, action, entity, scope) VALUES (?, ?, NULL, 'PNC added from a phone call', ?, 'firm')").bind(newId(), t, `${name} (${origin})`.slice(0, 300)),
  ]);
  return true;
}

/** A call has a result (it ended, or a voicemail or AI message arrived): make the PNC if it's a new caller, and log it in the PNC's history. */
export async function settleCall(env: Env, callSid: string, s?: PhoneSettings) {
  const settings = s ?? (await loadPhoneSettings(env.DB));
  let call = await getCall(env, callSid);
  if (!call) return;
  const ready = call.ended_at || (call.outcome === 'ai' && call.ai_message);
  if (!ready) return;
  if (await createPncFromCall(env, call, settings)) call = (await getCall(env, callSid))!;
  else if (call.pnc_created && call.pnc_id && call.outcome) {
    // A missed call that turned out to be a voicemail: keep the PNC's "came in through" up to date.
    const origin = ORIGIN[call.outcome];
    if (origin) await env.DB.prepare("UPDATE pncs SET data = json_set(data, '$.createdFrom', ?) WHERE id = ? AND json_extract(data, '$.createdFrom') LIKE 'Phone: %'")
      .bind(`Phone: ${origin} on ${lineName(settings, call.line)}`, call.pnc_id).run();
  }
  if (call.ended_at) await logAttempt(env, call, settings);
}

/** A voicemail transcript for a PNC this call created goes into its summary too. */
export async function addTranscriptToPnc(env: Env, callSid: string) {
  const call = await getCall(env, callSid);
  if (!call?.pnc_created || !call.pnc_id || !call.transcript) return;
  await env.DB.prepare("UPDATE pncs SET data = json_set(data, '$.summary', substr(json_extract(data, '$.summary') || char(10) || char(10) || 'Voicemail transcript (automatic, may contain errors): ' || ?, 1, 4000)) WHERE id = ? AND instr(json_extract(data, '$.summary'), 'Voicemail transcript') = 0")
    .bind(call.transcript, call.pnc_id).run();
}

/* ---------------- Calls needing a call back ---------------- */

/**
 * Missed calls, voicemails and AI messages from the last 14 days that still need someone to deal with them: not marked
 * handled, no later answered call from the same number, and no contact attempt logged on the PNC since.
 */
export async function callsNeedingCallBack(env: Env, limit = 100) {
  const since = new Date(Date.now() - 14 * 86400_000).toISOString();
  const { results } = await env.DB.prepare(`SELECT c.id, c.number, c.call_sid, c.line, c.from_number, c.started_at, c.outcome, c.pnc_id, c.client_id, c.ai_message,
      p.name AS pnc_name, TRIM(cl.first_name || ' ' || cl.last_name) AS client_name
    FROM calls c LEFT JOIN pncs p ON p.id = c.pnc_id LEFT JOIN clients cl ON cl.id = c.client_id
    WHERE c.started_at > ? AND c.ended_at IS NOT NULL AND c.handled_at IS NULL
      AND (c.outcome IN ('missed', 'voicemail') OR (c.outcome = 'ai' AND c.ai_message IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM calls l WHERE l.from_number = c.from_number AND c.from_number <> '' AND l.outcome = 'answered' AND l.started_at > c.started_at)
      AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.pnc_id = c.pnc_id AND a.direction = 'out' AND a.at > c.started_at)
    ORDER BY c.started_at DESC LIMIT ?`).bind(since, limit).all<Record<string, string | null>>();
  return results;
}

export const CALL_KIND: Record<string, string> = { missed: 'Missed call', voicemail: 'Voicemail', ai: 'After-hours message' };
export const callTitle = (r: { pnc_name?: string | null; client_name?: string | null; from_number?: string | null; ai_message?: string | null }) =>
  r.pnc_name || r.client_name || parseAi(r.ai_message ?? null)?.caller_name || displayNumber(r.from_number || '') || 'Blocked number';
export const callLink = (r: { pnc_id?: string | null; client_id?: string | null }) => (r.pnc_id ? `pnc/${r.pnc_id}` : r.client_id ? `client/${r.client_id}` : 'pncs');

/* ---------------- Emails to intake ---------------- */

const esc = (s: string) => s.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
const toronto = (iso: string) => new Date(iso).toLocaleString('en-CA', { timeZone: 'America/Toronto', dateStyle: 'medium', timeStyle: 'short' });

/**
 * Once a minute: email intake about missed calls, voicemails and AI messages that ended at least a minute ago (so a
 * missed call that turns into a voicemail is emailed once, as a voicemail). Emails give the caller's number and who
 * it is, with a sign-in link; recordings, transcripts and messages stay in Momentum.
 */
export async function emailIntake(env: Env) {
  const db = env.DB;
  const s = await loadPhoneSettings(db);
  const cutoff = new Date(Date.now() - 60_000).toISOString(), since = new Date(Date.now() - 86400_000).toISOString();
  const { results } = await db.prepare(`SELECT c.*, p.name AS pnc_name, TRIM(cl.first_name || ' ' || cl.last_name) AS client_name FROM calls c
      LEFT JOIN pncs p ON p.id = c.pnc_id LEFT JOIN clients cl ON cl.id = c.client_id
    WHERE c.ended_at IS NOT NULL AND c.ended_at <= ? AND c.ended_at > ? AND c.handled_at IS NULL AND c.emailed <> c.outcome
      AND (c.outcome IN ('missed', 'voicemail') OR (c.outcome = 'ai' AND c.ai_message IS NOT NULL)) LIMIT 20`).bind(cutoff, since).all<CallRow & { pnc_name: string | null; client_name: string | null; emailed: string }>();
  if (!results.length) return 0;
  const intake = await intakeMemberId(env, s);
  const intakeEmail = intake ? await db.prepare('SELECT email FROM members WHERE id = ?').bind(intake).first<string>('email') : null;
  const to = [...new Set([intakeEmail, ...s.alertEmails].filter((x): x is string => !!x).map(x => x.toLowerCase()))];
  const fromEmail = s.notifyFromEmail || (env.EMAIL_PROVIDER === 'log' ? 'phones@example.test' : '');
  const skip = !to.length ? 'No one to email: choose the intake person in Phone settings.' : !providerReady(env) ? 'Email sending isn’t configured.' : !fromEmail ? 'Set the sender address in Phone settings.' : '';
  let sent = 0;
  for (const c of results) {
    // Claim it first, so two runs can't both send it.
    const claim = await db.prepare('UPDATE calls SET emailed = ?, email_error = ? WHERE id = ? AND emailed = ?').bind(c.outcome, skip, c.id, c.emailed).run();
    if (!claim.meta.changes || skip) continue;
    const kind = CALL_KIND[c.outcome!], who = callTitle(c), line = lineName(s, c.line);
    const known = c.pnc_id ? (c.pnc_created ? 'New PNC (added automatically)' : 'Existing PNC') : c.client_id ? 'Existing client' : 'Not matched';
    const rows: [string, string][] = [['Caller', who], ['Number', displayNumber(c.from_number) || 'Blocked'], ['Line', line], ['When', toronto(c.started_at)], ['In Momentum', known]];
    const link = `${(env.PUBLIC_BASE_URL || '').replace(/\/$/, '')}/#/${callLink(c)}`;
    const intro = c.outcome === 'voicemail' ? `${who} left a voicemail.` : c.outcome === 'ai' ? `${who} left a message with the after-hours AI agent.` : `${who} called and hung up before anyone answered.`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:640px">
<div style="border-top:4px solid #4a1f61;padding:16px 0 4px"><strong style="color:#4a1f61">Momentum Phones</strong></div>
<p>${esc(intro)} Please call back.</p>
<table style="border-collapse:collapse;font-size:14px">${rows.map(([k, v]) => `<tr><td style="padding:4px 14px 4px 0;color:#666">${esc(k)}</td><td style="padding:4px 0">${esc(v)}</td></tr>`).join('')}</table>
<p style="margin-top:18px"><a href="${esc(link)}" style="background:#4a1f61;color:#fff;padding:9px 16px;text-decoration:none;display:inline-block">Open in Momentum</a></p>
<p style="color:#777;font-size:12px">Sign in to Momentum to listen to voicemails and read messages. Recordings and messages are never sent by email.</p></div>`;
    const text = [`${intro} Please call back.`, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', `Open in Momentum: ${link}`, '(Sign in to listen to voicemails and read messages. They are never sent by email.)'].join('\n');
    const errors: string[] = [];
    for (const addr of to) {
      try { const r = await sendNotice(env, { fromName: s.notifyFromName || 'Momentum Phones', fromEmail, to: addr, subject: `${kind}: ${who}`.slice(0, 200), html, text }); if (!r.ok) errors.push(`${addr}: ${r.error}`); }
      catch (e) { errors.push(`${addr}: ${(e as Error).message}`); }
    }
    if (errors.length) await db.prepare('UPDATE calls SET email_error = ? WHERE id = ?').bind(errors.join('; ').slice(0, 1000), c.id).run();
    else sent++;
  }
  return sent;
}
