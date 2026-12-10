import { timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import type { AppEnv, Env } from '../env';
import { telnyx } from '../fax/provider';
import {
  createCall, finishCall, getCall, isBusy, isEndStatus, legAnswered, legEnded, phoneClock, saveRecording, startLeg, updateCall,
} from './engine';
import { addTranscriptToPnc, settleCall } from './intake';
import { decideDirectRoute, decideRoute, identifyLine, LINE_KEYS, normalizeNumber, ringOrder, type LineKey } from './routing';
import { loadPhoneSettings, type PhoneSettings } from './settings';
import * as texml from './texml';
import { twilioVerify } from './twilio';
import { endOutbound, getOutbound } from './outbound';

/**
 * The phone webhooks, for Telnyx (TeXML) and Twilio (TwiML). A request carrying Twilio's signature is checked with
 * TWILIO_AUTH_TOKEN and answered in Twilio's dialect; everything else is treated as Telnyx. The Telnyx TeXML endpoints (ported from the momentum-phone reference, src/app.js). Telnyx waits on each answer while the
 * caller hears ringing, so each one only reads and writes the database before answering; slower work (copying voicemail
 * audio) happens after. Every path needs the secret token (PHONE_WEBHOOK_TOKEN); requests Telnyx signs are checked with
 * the same Ed25519 key as faxes. Answers contain only call instructions, never call or client details.
 */
export const phoneHooks = new Hono<AppEnv>();

type Vars = { body: Record<string, string>; settings: PhoneSettings; carrier: texml.Carrier };
const vars = new WeakMap<Request, Vars>();
const v = (c: Context<AppEnv>) => vars.get(c.req.raw)!;

export function tokenOk(env: Env, token: string) {
  const want = env.PHONE_WEBHOOK_TOKEN || '';
  if (want.length < 32 || token.length !== want.length) return false;
  return timingSafeEqual(Buffer.from(token), Buffer.from(want));
}

/** Telnyx sends TeXML callbacks as form posts and AI-assistant tool calls as JSON; read either into flat strings. */
function parseBody(raw: string, type: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (type.includes('json') || /^\s*\{/.test(raw)) {
    let j: unknown = {};
    try { j = JSON.parse(raw); } catch { /* empty */ }
    const flat = (o: unknown) => { if (o && typeof o === 'object') for (const [k, val] of Object.entries(o as Record<string, unknown>)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) flat(val); else if (!(k in out)) out[k] = val == null ? '' : String(val);
    } };
    flat(j);
  } else for (const [k, val] of new URLSearchParams(raw)) out[k] = val;
  return out;
}
const pick = (b: Record<string, string>, ...names: string[]) => { for (const n of names) if (b[n] !== undefined && b[n] !== '') return b[n]; return undefined; };
const num = (s: string | undefined) => (s === undefined || s === '' || Number.isNaN(Number(s)) ? undefined : Number(s));

phoneHooks.use('/hooks/phone/:token/*', async (c, next) => {
  if (!tokenOk(c.env, c.req.param('token') ?? '')) return c.json({ error: 'Not found.' }, 404);
  const raw = await c.req.text();
  if (raw.length > 200_000) return c.json({ error: 'Too large.' }, 413);
  const settings = await loadPhoneSettings(c.env.DB);
  const twilioSig = c.req.header('x-twilio-signature');
  if (twilioSig) {
    // Twilio signs the exact public address it called, so rebuild it from PUBLIC_BASE_URL (the server sits behind Caddy).
    const u = new URL(c.req.url);
    if (!twilioVerify(c.env.TWILIO_AUTH_TOKEN, `${base(c)}${u.pathname}${u.search}`, raw, twilioSig)) {
      console.warn('Phone webhook refused: bad Twilio signature, or TWILIO_AUTH_TOKEN isn’t set');
      return c.json({ error: 'Invalid signature.' }, 401);
    }
    vars.set(c.req.raw, { body: parseBody(raw, c.req.header('content-type') || ''), settings, carrier: 'twilio' });
    return next();
  }
  const signed = !!c.req.header('telnyx-signature-ed25519');
  if (signed ? !(c.env.TELNYX_PUBLIC_KEY && telnyx.verify(c.env, raw, n => c.req.header(n))) : settings.requireSignature) {
    console.warn('Phone webhook refused: bad or missing signature');
    return c.json({ error: 'Invalid signature.' }, 401);
  }
  vars.set(c.req.raw, { body: parseBody(raw, c.req.header('content-type') || ''), settings, carrier: 'telnyx' });
  await next();
});

const xml = (c: Context<AppEnv>, body: string) => c.body(body, 200, { 'content-type': 'text/xml; charset=utf-8', 'cache-control': 'no-store' });
const base = (c: Context<AppEnv>) => (c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin).replace(/\/$/, '');
const hookUrl = (c: Context<AppEnv>, path: string, params: Record<string, string> = {}) => {
  const qs = new URLSearchParams(params).toString();
  return `${base(c)}/hooks/phone/${c.req.param('token')}/${path}${qs ? `?${qs}` : ''}`;
};

/** Where to ring a person: their cell on Twilio; on Telnyx, their softphone (null when they aren't linked to a staff member with a SIP username). */
async function phoneFor(env: Env, s: PhoneSettings, person: string, carrier: texml.Carrier) {
  const p = s.people.find(x => x.key === person);
  if (carrier === 'twilio') return p?.cell ? { memberId: p.memberId ?? null, uri: '', cell: p.cell as string } : null;
  if (!p?.memberId) return null;
  const m = await env.DB.prepare('SELECT id, sip_username FROM members WHERE id = ? AND active = 1').bind(p.memberId).first<{ id: string; sip_username: string }>();
  return m?.sip_username ? { memberId: m.id, uri: `sip:${m.sip_username}@sip.telnyx.com`, cell: '' } : null;
}

function isBox(s: PhoneSettings, box: string) {
  return (LINE_KEYS as string[]).includes(box) || (box.startsWith('direct:') && s.people.some(p => p.key === box.slice(7)));
}

/** A main line's general voicemail box, or a person's own box. */
async function voicemailFor(c: Context<AppEnv>, callSid: string, box: string) {
  const s = v(c).settings;
  if (!isBox(s, box)) box = 'ontario';
  await updateCall(c.env, callSid, { voicemail_box: box });
  let greeting: string, audio = '';
  if (box.startsWith('direct:')) {
    const name = s.people.find(p => p.key === box.slice(7))?.name ?? 'the person you called';
    greeting = `You have reached ${name} at ${s.firmName}. Please leave your name, number and a short message after the tone, and ${name} will call you back.`;
  } else ({ greeting, greetingAudioUrl: audio } = s.lines[box as LineKey]);
  const call = { call: callSid };
  return xml(c, texml.voicemail({
    greeting, greetingAudioUrl: audio, actionUrl: hookUrl(c, 'voicemail-done', call),
    recordingUrl: hookUrl(c, 'voicemail-recording', call), transcriptUrl: hookUrl(c, 'voicemail-transcript', call), carrier: v(c).carrier,
  }));
}

/** Rings the first person in `order` who has a phone set up; with nobody left, the caller reaches voicemail. */
async function ringNext(c: Context<AppEnv>, callSid: string, callId: string, order: string[], role: 'primary' | 'backup', box: string, label: string) {
  const { settings: s, carrier } = v(c);
  for (let i = 0; i < order.length; i++) {
    const sip = await phoneFor(c.env, s, order[i], carrier);
    if (!sip) { console.warn(`Phone: ${order[i]} has ${carrier === 'twilio' ? 'no cell number' : 'no linked staff member or SIP username'}; skipped`); role = 'backup'; continue; }
    await startLeg(c.env, callId, order[i], sip.memberId, role);
    if (sip.cell) return xml(c, texml.dialCell({
      number: sip.cell, ringSeconds: s.ringSeconds,
      actionUrl: hookUrl(c, 'dial-result', { call: callSid, agent: order[i], next: order.slice(i + 1).join(','), box, label, screen: '1' }),
      legStatusUrl: hookUrl(c, 'leg-status', { call: callSid, agent: order[i], screen: '1' }),
      screenUrl: hookUrl(c, 'screen', { call: callSid, agent: order[i], label }),
    }));
    return xml(c, texml.dialAgent({
      sipUri: sip.uri, ringSeconds: s.ringSeconds, displayName: label,
      actionUrl: hookUrl(c, 'dial-result', { call: callSid, agent: order[i], next: order.slice(i + 1).join(','), box, label }),
      legStatusUrl: hookUrl(c, 'leg-status', { call: callSid, agent: order[i] }),
    }));
  }
  return voicemailFor(c, callSid, box);
}

// 1. A call arrives on one of the numbers.
phoneHooks.post('/hooks/phone/:token/inbound', async c => {
  const { body: b, settings: s } = v(c);
  const callSid = pick(b, 'CallSid', 'call_sid', 'CallSidLegacy');
  if (!callSid) return xml(c, texml.hangup());
  const from = normalizeNumber(pick(b, 'From', 'from')), to = normalizeNumber(pick(b, 'To', 'to'));
  const callerName = (pick(b, 'CallerName', 'caller_name', 'CallerIdName', 'caller_id_name') ?? '').slice(0, 80);
  const now = phoneClock.now();
  const line = identifyLine(s, to);

  if (!line) {
    console.warn('Phone: a call arrived on a number that isn’t in Phone settings; sent to Ontario voicemail');
    await createCall(c.env, { callSid, line: 'ontario', from, to, callerName, routeMode: 'voicemail' });
    return voicemailFor(c, callSid, 'ontario');
  }

  if (line.kind === 'direct') {
    const box = `direct:${line.person}`;
    const route = decideDirectRoute(s, line.person, now);
    const busy = route.mode === 'live' && (await isBusy(c.env, line.person));
    const id = await createCall(c.env, { callSid, line: box, from, to, callerName, routeMode: route.mode, busySkipped: busy ? [line.person] : [] });
    if (route.mode !== 'live' || busy) return voicemailFor(c, callSid, box);
    return ringNext(c, callSid, id, [line.person], 'primary', box, `${s.firmName} direct`);
  }

  const { lineKey } = line;
  const route = decideRoute(s, lineKey, now);
  if (route.mode === 'after_hours') {
    const shift = route.reason === 'holiday' ? 'Holiday' : 'After hours';
    if (s.aiAssistantId && v(c).carrier === 'telnyx') {   // the AI assistant is a Telnyx feature; on Twilio, after-hours callers reach voicemail
      await createCall(c.env, { callSid, line: lineKey, from, to, callerName, routeMode: 'after_hours', shift, outcome: 'ai' });
      return xml(c, texml.aiAgent(s.aiAssistantId));
    }
    await createCall(c.env, { callSid, line: lineKey, from, to, callerName, routeMode: 'after_hours', shift });
    return voicemailFor(c, callSid, lineKey);
  }

  const busy = new Set<string>();
  for (const p of [route.primary, route.backup]) if (p && (await isBusy(c.env, p))) busy.add(p);
  const { order, skipped } = ringOrder(route, p => busy.has(p));
  const id = await createCall(c.env, { callSid, line: lineKey, from, to, callerName, routeMode: 'live', shift: route.shift, busySkipped: skipped });
  return ringNext(c, callSid, id, order, order[0] === route.primary ? 'primary' : 'backup', lineKey, s.lines[lineKey].label);
});

// 2. A ring attempt finished: answered and done, or on to the next person or voicemail.
phoneHooks.post('/hooks/phone/:token/dial-result', async c => {
  const { body: b, settings: s } = v(c);
  const callSid = c.req.query('call') ?? '', agent = c.req.query('agent') ?? '', box = c.req.query('box') ?? 'ontario', label = (c.req.query('label') ?? '').slice(0, 128);
  const status = String(pick(b, 'DialCallStatus', 'dial_call_status', 'CallStatus') ?? '').toLowerCase();
  const duration = num(pick(b, 'DialCallDuration', 'dial_call_duration'));
  const call = await getCall(c.env, callSid);
  if (!call) return voicemailFor(c, callSid, box);
  // A screened cell only counts as answered once the person pressed 1 (its own voicemail also "completes" the call).
  const answered = call.answered_by === agent || (c.req.query('screen') !== '1' && status === 'completed' && (duration ?? 0) > 0);
  if (answered && !call.answered_by) await legAnswered(c.env, call, agent);
  await legEnded(c.env, call, agent, answered ? 'answered' : status || 'no-answer', duration);
  if (answered) return xml(c, texml.hangup());

  const known = new Set(s.people.map(p => p.key));
  const next: string[] = [];
  for (const a of (c.req.query('next') ?? '').split(',')) if (known.has(a) && !(await isBusy(c.env, a))) next.push(a);
  return ringNext(c, callSid, call.id, next, 'backup', box, label);
});

// 3. Status of each ring attempt (ringing, answered, hung up).
phoneHooks.post('/hooks/phone/:token/leg-status', async c => {
  const b = v(c).body;
  const call = await getCall(c.env, c.req.query('call') ?? ''), agent = c.req.query('agent') ?? '';
  if (call && agent) {
    const status = String(pick(b, 'CallStatus', 'call_status', 'status') ?? '').toLowerCase();
    if ((status === 'in-progress' || status === 'answered') && c.req.query('screen') !== '1') await legAnswered(c.env, call, agent);
    if (isEndStatus(status)) await legEnded(c.env, (await getCall(c.env, call.call_sid))!, agent, status, num(pick(b, 'CallDuration', 'call_duration', 'Duration')));
  }
  return c.body(null, 204);
});

// 3b. Twilio cells: the person who picked up presses 1 to take the call.
phoneHooks.post('/hooks/phone/:token/screen', c => {
  const label = (c.req.query('label') ?? '').slice(0, 80) || v(c).settings.firmName;
  return xml(c, texml.screen({ prompt: `${label} call. Press 1 to answer.`, actionUrl: hookUrl(c, 'screen-result', { call: c.req.query('call') ?? '', agent: c.req.query('agent') ?? '' }) }));
});

phoneHooks.post('/hooks/phone/:token/screen-result', async c => {
  const call = await getCall(c.env, c.req.query('call') ?? ''), agent = c.req.query('agent') ?? '';
  if (pick(v(c).body, 'Digits') !== '1' || !call || (call.answered_by && call.answered_by !== agent)) return xml(c, texml.hangup());
  await legAnswered(c.env, call, agent);
  return xml(c, texml.connect());
});

// 4. Voicemail.
phoneHooks.post('/hooks/phone/:token/voicemail-done', c => xml(c, texml.hangup()));

phoneHooks.post('/hooks/phone/:token/voicemail-recording', async c => {
  const b = v(c).body;
  const callSid = c.req.query('call') ?? '';
  const url = pick(b, 'RecordingUrl', 'recording_url', 'PublicRecordingUrl');
  const secs = num(pick(b, 'RecordingDuration', 'recording_duration')) ?? 0;
  const call = await getCall(c.env, callSid);
  if (!call || !url || secs < 2) return c.body(null, 204);   // the caller hung up without leaving a message
  await updateCall(c.env, callSid, { outcome: 'voicemail', voicemail_seconds: secs, recording_url: url.slice(0, 2000), recording_status: 'Pending' });
  await settleCall(c.env, callSid, v(c).settings);   // if the call already ended as "missed", it's a voicemail after all
  void saveRecording(c.env, call.id).catch(e => console.error('Voicemail copy failed', (e as Error).message));
  return c.body(null, 204);
});

phoneHooks.post('/hooks/phone/:token/voicemail-transcript', async c => {
  const text = pick(v(c).body, 'TranscriptionText', 'transcription_text', 'transcript', 'Transcription');
  if (text) {
    await updateCall(c.env, c.req.query('call') ?? '', { transcript: text.slice(0, 20_000) });
    await addTranscriptToPnc(c.env, c.req.query('call') ?? '');
  }
  return c.body(null, 204);
});

// 5. The after-hours AI agent's save_message tool. Phase 2 turns new callers into PNCs and alerts intake.
const AI_FIELDS = ['caller_name', 'callback_number', 'email', 'location', 'matter_type', 'details', 'best_time', 'urgent'] as const;
phoneHooks.post('/hooks/phone/:token/ai-message', async c => {
  const b = v(c).body;
  const msg: Record<string, string> = {};
  for (const k of AI_FIELDS) if (b[k]) msg[k] = String(b[k]).slice(0, k === 'details' ? 4000 : 300);
  const db = c.env.DB, callback = normalizeNumber(msg.callback_number);
  const sid = pick(b, 'call_sid', 'CallSid', 'call_control_id', 'call_session_id');
  const since = new Date(Date.now() - 2 * 3600_000).toISOString();
  // Which call is this? Telnyx's own id if it sent one; otherwise the latest after-hours AI call from that number, then the latest one waiting for a message.
  let call = sid ? await getCall(c.env, sid) : null;
  call ??= callback ? await db.prepare("SELECT * FROM calls WHERE outcome = 'ai' AND ai_message IS NULL AND from_number = ? AND started_at > ? ORDER BY started_at DESC LIMIT 1").bind(callback, since).first() : null;
  call ??= await db.prepare("SELECT * FROM calls WHERE outcome = 'ai' AND ai_message IS NULL AND started_at > ? ORDER BY started_at DESC LIMIT 1").bind(new Date(Date.now() - 30 * 60_000).toISOString()).first();
  if (call) {
    await updateCall(c.env, call.call_sid, { ai_message: JSON.stringify(msg) });
    await settleCall(c.env, call.call_sid, v(c).settings);
  } else {
    // Never lose a message: keep it as its own record.
    const id = await createCall(c.env, { callSid: `ai-message:${crypto.randomUUID()}`, line: 'ontario', from: callback, to: '', routeMode: 'after_hours', shift: 'After hours', outcome: 'ai' });
    await db.prepare('UPDATE calls SET ai_message = ?, ended_at = started_at WHERE id = ?').bind(JSON.stringify(msg), id).run();
    const sidOf = await db.prepare('SELECT call_sid FROM calls WHERE id = ?').bind(id).first<string>('call_sid');
    await settleCall(c.env, sidOf!, v(c).settings);
  }
  return c.json({ ok: true, message: 'Message recorded. Tell the caller the team will call back the next business day.' });
});

// 6. The whole call is over (the TeXML application's status callback).
phoneHooks.post('/hooks/phone/:token/call-status', async c => {
  const b = v(c).body;
  const callSid = pick(b, 'CallSid', 'call_sid', 'CallSidLegacy');
  const status = String(pick(b, 'CallStatus', 'call_status') ?? '').toLowerCase();
  if (callSid && isEndStatus(status) && (await finishCall(c.env, callSid, num(pick(b, 'CallDuration', 'call_duration', 'Duration'))))) await settleCall(c.env, callSid, v(c).settings);
  return c.body(null, 204);
});

// 7. Outgoing calls (Twilio only): Twilio rang the staff member's cell from Momentum (routes/phone.ts, POST /outbound).
const outboundCall = async (c: Context<AppEnv>) => (v(c).carrier === 'twilio' ? getOutbound(c.env, c.req.query('id') ?? '') : null);

phoneHooks.post('/hooks/phone/:token/outbound-connect', async c => {
  const o = await outboundCall(c);
  if (!o) return xml(c, texml.hangup());
  return xml(c, texml.screen({ prompt: 'Your call from Momentum. Press 1 to connect.', actionUrl: hookUrl(c, 'outbound-go', { id: o.id }) }));
});

phoneHooks.post('/hooks/phone/:token/outbound-go', async c => {
  const o = await outboundCall(c);
  if (!o || o.ended_at) return xml(c, texml.hangup());
  if (pick(v(c).body, 'Digits') !== '1') { await endOutbound(c.env, o.id, 'you-missed'); return xml(c, texml.hangup()); }
  await c.env.DB.prepare("UPDATE outbound_calls SET status = 'calling-them' WHERE id = ?").bind(o.id).run();
  return xml(c, texml.dialOut({ callerId: o.from_number, number: o.to_number, actionUrl: hookUrl(c, 'outbound-done', { id: o.id }), legStatusUrl: hookUrl(c, 'outbound-leg', { id: o.id }) }));
});

phoneHooks.post('/hooks/phone/:token/outbound-leg', async c => {
  const o = await outboundCall(c);
  const status = String(pick(v(c).body, 'CallStatus') ?? '').toLowerCase();
  if (o && !o.ended_at && (status === 'in-progress' || status === 'answered'))
    await c.env.DB.prepare("UPDATE outbound_calls SET status = 'connected', connected_at = COALESCE(connected_at, ?) WHERE id = ?").bind(new Date().toISOString(), o.id).run();
  return c.body(null, 204);
});

const DIAL_END: Record<string, string> = { completed: 'ended', answered: 'ended', 'no-answer': 'no-answer', busy: 'busy', failed: 'failed', canceled: 'ended' };
phoneHooks.post('/hooks/phone/:token/outbound-done', async c => {
  const o = await outboundCall(c);
  if (o) {
    const b = v(c).body, status = String(pick(b, 'DialCallStatus') ?? '').toLowerCase();
    await endOutbound(c.env, o.id, DIAL_END[status] ?? 'ended', num(pick(b, 'DialCallDuration')));
  }
  return xml(c, texml.hangup());
});

// The call to the staff member's cell is over (it also ends the whole call).
phoneHooks.post('/hooks/phone/:token/outbound-status', async c => {
  const o = await outboundCall(c);
  const b = v(c).body, status = String(pick(b, 'CallStatus') ?? '').toLowerCase();
  if (o && !o.ended_at && isEndStatus(status)) {
    if (o.status === 'calling-you') await endOutbound(c.env, o.id, status === 'failed' ? 'failed' : 'you-missed');
    else {
      const talk = o.connected_at ? Math.max(0, Math.round((Date.now() - Date.parse(o.connected_at)) / 1000)) : 0;
      await endOutbound(c.env, o.id, o.status === 'connected' ? 'ended' : 'no-answer', o.status === 'connected' ? talk : undefined);
    }
  }
  return c.body(null, 204);
});
