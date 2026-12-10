import { createHash } from 'node:crypto';
import type { Env } from '../env';
import { newId, nowIso } from '../util';
import { matchDigits } from './routing';
import { loadPhoneSettings, type PhoneSettings } from './settings';

/**
 * Call records (ported from the momentum-phone reference, src/db.js) plus what Momentum adds:
 * matching the caller to a PNC or client, logging the call in the PNC's contact history, and keeping the voicemail audio.
 */

/** The routing clock. Tests move it; everything else uses the real time. */
export const phoneClock = { now: () => new Date() };

export type CallRow = {
  id: string; call_sid: string; line: string; from_number: string; to_number: string; started_at: string; ended_at: string | null;
  route_mode: string; shift: string; outcome: string | null; answered_by: string | null; answered_member_id: string | null; answered_role: string | null;
  answered_at: string | null; wait_seconds: number | null; talk_seconds: number | null; busy_skipped: string; voicemail_box: string | null;
  voicemail_seconds: number | null; recording_url: string | null; recording_status: string; recording_attempts: number; recording_error: string;
  transcript: string; ai_message: string | null; pnc_id: string | null; client_id: string | null; caller_name: string; pnc_created: number;
};

const secondsBetween = (a: string | null, b: string | null) => (a && b ? Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000)) : null);
const ENDED = ['completed', 'busy', 'no-answer', 'failed', 'canceled'];
export const isEndStatus = (s: string) => ENDED.includes(s);

export const getCall = (env: Env, callSid: string) => env.DB.prepare('SELECT * FROM calls WHERE call_sid = ?').bind(callSid).first<CallRow>();

/** The open PNC (or else the most recent one) and the client whose phone number matches the caller's. */
export async function matchCaller(env: Env, from: string) {
  const d = matchDigits(from);
  if (!d) return { pncId: null, clientId: null };
  const [pnc, client] = await Promise.all([
    env.DB.prepare(`SELECT id FROM pncs WHERE phone_digits = ? ORDER BY CASE WHEN status IN ('Retained', 'Referred', 'Not retained', 'Closed') THEN 1 ELSE 0 END, updated_at DESC LIMIT 1`).bind(d).first<string>('id'),
    env.DB.prepare('SELECT id FROM clients WHERE phone_digits = ? ORDER BY updated_at DESC LIMIT 1').bind(d).first<string>('id'),
  ]);
  return { pncId: pnc ?? null, clientId: client ?? null };
}

export async function createCall(env: Env, c: { callSid: string; line: string; from: string; to: string; callerName?: string; routeMode: string; shift?: string; busySkipped?: string[]; outcome?: string; voicemailBox?: string }) {
  const m = await matchCaller(env, c.from);
  const t = nowIso(), id = newId();
  const r = await env.DB.prepare(`INSERT OR IGNORE INTO calls (id, call_sid, line, from_number, to_number, caller_name, started_at, route_mode, shift, busy_skipped, outcome, voicemail_box, pnc_id, client_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, c.callSid, c.line, c.from, c.to, c.callerName ?? '', t, c.routeMode, c.shift ?? '', (c.busySkipped ?? []).join(','), c.outcome ?? null, c.voicemailBox ?? null, m.pncId, m.clientId, t).run();
  return r.meta.changes ? id : (await getCall(env, c.callSid))?.id ?? id;
}

/** Only these columns may be set through update(). */
const FIELDS = ['outcome', 'voicemail_box', 'voicemail_seconds', 'recording_url', 'recording_status', 'transcript', 'ai_message', 'ended_at', 'talk_seconds'] as const;
export async function updateCall(env: Env, callSid: string, fields: Partial<Record<(typeof FIELDS)[number], string | number | null>>) {
  const keys = Object.keys(fields).filter(k => (FIELDS as readonly string[]).includes(k));
  if (!keys.length) return;
  await env.DB.prepare(`UPDATE calls SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE call_sid = ?`).bind(...keys.map(k => (fields as Record<string, unknown>)[k]), callSid).run();
}

export async function startLeg(env: Env, callId: string, agent: string, memberId: string | null, role: string) {
  await env.DB.prepare('INSERT INTO call_legs (call_id, agent, member_id, role, started_at) VALUES (?, ?, ?, ?, ?)').bind(callId, agent, memberId, role, nowIso()).run();
}

type Leg = { id: number; role: string; answered_at: string | null; ended_at: string | null; member_id: string | null };
const openLeg = (env: Env, callId: string, agent: string) =>
  env.DB.prepare('SELECT id, role, answered_at, ended_at, member_id FROM call_legs WHERE call_id = ? AND agent = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1').bind(callId, agent).first<Leg>();
const lastLeg = (env: Env, callId: string, agent: string) =>
  env.DB.prepare('SELECT id, role, answered_at, ended_at, member_id FROM call_legs WHERE call_id = ? AND agent = ? ORDER BY id DESC LIMIT 1').bind(callId, agent).first<Leg>();

export async function legAnswered(env: Env, call: CallRow, agent: string) {
  const leg = await openLeg(env, call.id, agent);
  if (!leg || leg.answered_at) return;
  const t = nowIso();
  await env.DB.batch([
    env.DB.prepare('UPDATE call_legs SET answered_at = ? WHERE id = ?').bind(t, leg.id),
    env.DB.prepare("UPDATE calls SET outcome = 'answered', answered_by = ?, answered_member_id = ?, answered_role = ?, answered_at = ?, wait_seconds = ? WHERE id = ? AND answered_by IS NULL")
      .bind(agent, leg.member_id, leg.role, t, secondsBetween(call.started_at, t), call.id),
  ]);
}

export async function legEnded(env: Env, call: CallRow, agent: string, result: string, durationSeconds?: number) {
  const leg = (await openLeg(env, call.id, agent)) ?? (await lastLeg(env, call.id, agent));
  if (!leg) return;
  const t = nowIso();
  if (!leg.ended_at) await env.DB.prepare('UPDATE call_legs SET ended_at = ?, result = COALESCE(result, ?) WHERE id = ?').bind(t, result, leg.id).run();
  if (leg.answered_at) {
    const talk = Number.isFinite(durationSeconds) && durationSeconds! > 0 ? durationSeconds! : secondsBetween(leg.answered_at, t);
    await env.DB.prepare('UPDATE calls SET talk_seconds = ? WHERE id = ? AND answered_by = ?').bind(talk, call.id, agent).run();
  }
}

/**
 * Someone is busy if they're on a call that hasn't ended, or their phone is ringing with another caller right now.
 * The 4-hour window stops a lost "call ended" message from blocking them forever.
 */
export async function isBusy(env: Env, agent: string) {
  const now = Date.now();
  const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM call_legs WHERE agent = ? AND ended_at IS NULL AND started_at > ? AND (answered_at IS NOT NULL OR started_at > ?)`)
    .bind(agent, new Date(now - 4 * 3600_000).toISOString(), new Date(now - 60_000).toISOString()).first<number>('n');
  return (n ?? 0) > 0;
}

/** The whole call is over: close it and any legs still ringing. (intake.settleCall then makes a new caller's PNC and logs the call in its history.) */
export async function finishCall(env: Env, callSid: string, durationSeconds?: number) {
  const call = await getCall(env, callSid);
  if (!call) return null;
  const t = nowIso();
  const outcome = call.outcome ?? 'missed';
  let talk = call.talk_seconds;
  if (outcome === 'ai' && !talk) talk = Number.isFinite(durationSeconds) && durationSeconds! > 0 ? durationSeconds! : secondsBetween(call.started_at, t);
  if (call.answered_by && !talk && call.answered_at) talk = secondsBetween(call.answered_at, t);
  await env.DB.batch([
    env.DB.prepare("UPDATE call_legs SET ended_at = ?, result = COALESCE(result, 'caller-hung-up') WHERE call_id = ? AND ended_at IS NULL").bind(t, call.id),
    env.DB.prepare('UPDATE calls SET ended_at = COALESCE(ended_at, ?), outcome = ?, talk_seconds = ? WHERE id = ?').bind(t, outcome, talk, call.id),
  ]);
  return getCall(env, callSid);
}

/* ---------------- The PNC's contact history ---------------- */

export function lineName(s: Pick<PhoneSettings, 'lines' | 'people'>, line: string) {
  if (line.startsWith('direct:')) return `${s.people.find(p => p.key === line.slice(7))?.name ?? line.slice(7)}’s direct line`;
  return s.lines[line as 'ontario' | 'alberta']?.label ?? line;
}
const mins = (secs: number | null) => (secs ? (secs < 60 ? `${secs} sec` : `${Math.round(secs / 60)} min`) : '');

/**
 * One history row per inbound call on a matched PNC, kept in step with the call: a call first counted as missed becomes
 * a voicemail if the recording arrives afterwards. Inbound calls never change the PNC's status.
 */
export async function logAttempt(env: Env, call: CallRow, settings?: Pick<PhoneSettings, 'lines' | 'people'>) {
  if (!call.pnc_id || !call.ended_at || !call.outcome) return;
  const s = settings ?? (await loadPhoneSettings(env.DB));
  const line = lineName(s, call.line);
  const who = call.answered_by ? s.people.find(p => p.key === call.answered_by)?.name ?? call.answered_by : '';
  const [method, outcome, notes] =
    call.outcome === 'answered' ? ['Call', 'Reached', `Inbound call on ${line}, answered by ${who}${call.talk_seconds ? ` (${mins(call.talk_seconds)})` : ''}.`]
    : call.outcome === 'voicemail' ? ['Voicemail', 'Left message', `Voicemail on ${line}${call.voicemail_seconds ? ` (${mins(call.voicemail_seconds)})` : ''}. Listen from the call record.`]
    : call.outcome === 'ai' ? ['Call', 'Left message', `After-hours call on ${line}, answered by the AI agent.`]
    : ['Call', 'Missed call', `Missed inbound call on ${line}: the caller hung up before anyone answered.`];
  await env.DB.prepare(`INSERT INTO attempts (id, pnc_id, at, method, outcome, notes, actor_id, created_at, direction, call_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'in', ?)
    ON CONFLICT(call_id) WHERE call_id IS NOT NULL DO UPDATE SET method = excluded.method, outcome = excluded.outcome, notes = excluded.notes, actor_id = excluded.actor_id`)
    .bind(newId(), call.pnc_id, call.started_at, method, outcome, notes, call.answered_member_id, nowIso(), call.id).run();
}

/* ---------------- Voicemail audio ---------------- */

const MAX_AUDIO = 25 * 1024 * 1024;
const TWILIO_HOST = /(^|\.)twilio\.com$/i;
/** Telnyx and Twilio serve recordings from their own APIs or from presigned links (Amazon S3, Twilio's CDN); nothing else is fetched. */
export function recordingUrlAllowed(url: string) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && [/(^|\.)telnyx\.com$/i, TWILIO_HOST, /(^|\.)twiliocdn\.com$/i, /(^|\.)amazonaws\.com$/i].some(r => r.test(u.hostname));
  } catch { return false; }
}
/** Tests replace this; the server uses fetch. */
export const recordingFetch = { fetch: (url: string, init?: RequestInit) => fetch(url, init) };

/** Copies a voicemail into Momentum. Retried by the once-a-minute run if it fails (up to 6 tries). */
export async function saveRecording(env: Env, callId: string) {
  const db = env.DB;
  const call = await db.prepare('SELECT id, recording_url, recording_status FROM calls WHERE id = ?').bind(callId).first<{ id: string; recording_url: string | null; recording_status: string }>();
  if (!call?.recording_url || call.recording_status === 'Saved') return;
  await db.prepare('UPDATE calls SET recording_attempts = recording_attempts + 1 WHERE id = ?').bind(callId).run();
  try {
    if (!recordingUrlAllowed(call.recording_url)) throw new Error('The recording link isn’t a Telnyx or Twilio HTTPS link.');
    const u = new URL(call.recording_url);
    const headers: Record<string, string> = {};
    if (/(^|\.)telnyx\.com$/i.test(u.hostname) && env.TELNYX_API_KEY) headers.authorization = `Bearer ${env.TELNYX_API_KEY}`;
    if (TWILIO_HOST.test(u.hostname)) {
      if (!/\.(mp3|wav)$/i.test(u.pathname)) u.pathname += '.mp3';   // Twilio's link has no extension; .mp3 is smaller than its default WAV
      if (env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) headers.authorization = `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64')}`;
    }
    const signal = AbortSignal.timeout(60_000);
    let res = await recordingFetch.fetch(u.href, { headers, redirect: 'manual', signal });
    if (res.status >= 300 && res.status < 400) {
      // Followed by hand so the API key never goes to the presigned link, and only to an allowed host.
      const to = res.headers.get('location') ? new URL(res.headers.get('location')!, u).href : '';
      if (!recordingUrlAllowed(to)) throw new Error('The recording link redirected somewhere unexpected.');
      res = await recordingFetch.fetch(to, { redirect: 'error', signal });
    }
    if (!res.ok) throw new Error(`The recording link returned ${res.status}.`);
    const type = (res.headers.get('content-type') || 'audio/mpeg').split(';')[0].trim().toLowerCase();
    if (!/^audio\//.test(type) && type !== 'application/octet-stream') throw new Error(`The recording link returned ${type}, not audio.`);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (!buf.length) throw new Error('The recording was empty.');
    if (buf.length > MAX_AUDIO) throw new Error('The recording is larger than 25 MB.');
    const contentType = type.startsWith('audio/') ? type : call.recording_url.toLowerCase().includes('.wav') ? 'audio/wav' : 'audio/mpeg';
    await db.batch([
      db.prepare('INSERT OR REPLACE INTO call_recordings (call_id, content_type, size, sha256, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(callId, contentType, buf.length, createHash('sha256').update(buf).digest('hex'), buf, nowIso()),
      db.prepare("UPDATE calls SET recording_status = 'Saved', recording_error = '' WHERE id = ?").bind(callId),
    ]);
  } catch (e) {
    const msg = String((e as Error).message || e).slice(0, 300);
    await db.prepare("UPDATE calls SET recording_status = 'Failed', recording_error = ? WHERE id = ?").bind(msg, callId).run();
    console.warn('Voicemail not saved yet', callId, msg);
  }
}

/** Once a minute: email new intake calls, send the nightly and weekly reports when due, and retry voicemails that couldn't be copied yet (Telnyx links last a while, so a few tries are enough). */
export async function runPhoneScheduler(env: Env) {
  const since = new Date(Date.now() - 60_000).toISOString();
  const { results } = await env.DB.prepare("SELECT id FROM calls WHERE recording_status IN ('Pending', 'Failed') AND recording_attempts < 6 AND started_at < ? LIMIT 20").bind(since).all<{ id: string }>();
  for (const r of results) await saveRecording(env, r.id);
  const { emailIntake } = await import('./intake');
  const emailed = await emailIntake(env);
  const { runPhoneReports } = await import('./reports');
  const reports = await runPhoneReports(env, phoneClock.now());
  return { recordings: results.length, emailed, reports };
}
