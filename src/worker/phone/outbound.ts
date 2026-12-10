import type { Env } from '../env';
import { fail, newId, nowIso } from '../util';
import { matchCaller } from './engine';
import { LINE_KEYS, normalizeNumber, type LineKey } from './routing';
import type { PhoneSettings } from './settings';

/**
 * Outgoing calls through Twilio ("ring my cell first"): Momentum asks Twilio to call the staff member's cell; when they
 * answer and press 1, Twilio dials the other person from the line's Twilio number and joins the two. Each step reports
 * back to the phone webhooks (hooks.ts, outbound-*), which keep the outbound_calls row and the PNC's contact history up to date.
 */

export type OutboundRow = {
  id: string; call_sid: string | null; member_id: string; line: string; from_number: string; staff_number: string; to_number: string;
  pnc_id: string | null; client_id: string | null; status: string; error: string; started_at: string; connected_at: string | null;
  ended_at: string | null; talk_seconds: number | null; attempt_id: string | null;
};

/** Tests replace this; the server uses fetch. */
export const twilioApi = { fetch: (url: string, init?: RequestInit) => fetch(url, init) };
const auth = (env: Env) => `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64')}`;
const apiBase = (env: Env) => `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID ?? '')}`;
const isNumber = (n: string) => /^\+1\d{10}$/.test(n);

export const callingReady = (env: Env) => !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && (env.PHONE_WEBHOOK_TOKEN || '').length >= 32);

async function twilioError(res: Response) {
  try {
    const j = (await res.json()) as { message?: string };
    return j.message ? `Twilio: ${j.message}` : `Twilio returned ${res.status}.`;
  } catch { return `Twilio returned ${res.status}.`; }
}

let cache: { at: number; sid: string; numbers: string[] } | null = null;
export const resetTwilioNumbers = () => { cache = null; };
/** The numbers on the Twilio account (cached for 10 minutes). */
export async function twilioNumbers(env: Env) {
  if (cache && cache.sid === env.TWILIO_ACCOUNT_SID && Date.now() - cache.at < 10 * 60_000) return cache.numbers;
  const res = await twilioApi.fetch(`${apiBase(env)}/IncomingPhoneNumbers.json?PageSize=100`, { headers: { authorization: auth(env) }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) fail(400, await twilioError(res));
  const j = (await res.json()) as { incoming_phone_numbers?: { phone_number: string }[] };
  const numbers = (j.incoming_phone_numbers ?? []).map(n => normalizeNumber(n.phone_number)).filter(isNumber);
  cache = { at: Date.now(), sid: env.TWILIO_ACCOUNT_SID ?? '', numbers };
  return numbers;
}

/** The number the other person sees: the line's own number (or one of its other numbers) on the Twilio account; failing that, any Twilio number. */
export async function fromNumberFor(env: Env, s: PhoneSettings, line: LineKey) {
  const owned = await twilioNumbers(env);
  const onTwilio = (k: LineKey) => [s.lines[k].number, ...(s.lines[k].otherNumbers ?? [])].filter(n => owned.includes(n));
  const pick = onTwilio(line)[0] ?? LINE_KEYS.flatMap(onTwilio)[0] ?? owned[0];
  if (!pick) fail(400, 'Your Twilio account has no phone number yet.');
  return pick;
}

/** The cell Twilio rings first: the person's cell in Phone settings, else their mobile in the Staff directory. */
export async function staffCell(env: Env, s: PhoneSettings, memberId: string) {
  const p = s.people.find(x => x.memberId === memberId && x.cell);
  if (p?.cell) return p.cell;
  const n = normalizeNumber((await env.DB.prepare('SELECT mobile FROM members WHERE id = ?').bind(memberId).first<string>('mobile')) ?? '');
  return isNumber(n) ? n : '';
}

export async function placeCall(env: Env, o: {
  memberId: string; cell: string; from: string; to: string; line: LineKey; pncId: string | null; clientId: string | null;
  hook: (path: string, params: Record<string, string>) => string;
}) {
  const db = env.DB, id = newId(), now = nowIso();
  let { pncId, clientId } = o;
  if (!pncId && !clientId) ({ pncId, clientId } = await matchCaller(env, o.to));
  await db.prepare(`INSERT INTO outbound_calls (id, member_id, line, from_number, staff_number, to_number, pnc_id, client_id, status, started_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'calling-you', ?, ?)`).bind(id, o.memberId, o.line, o.from, o.cell, o.to, pncId, clientId, now, now).run();
  const form = new URLSearchParams({
    To: o.cell, From: o.from, Url: o.hook('outbound-connect', { id }), Method: 'POST',
    StatusCallback: o.hook('outbound-status', { id }), StatusCallbackMethod: 'POST', Timeout: '25',
  });
  let res: Response;
  try {
    res = await twilioApi.fetch(`${apiBase(env)}/Calls.json`, {
      method: 'POST', headers: { authorization: auth(env), 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(), signal: AbortSignal.timeout(15_000),
    });
  } catch (e) { res = new Response(JSON.stringify({ message: `couldn’t reach Twilio (${(e as Error).message})` }), { status: 502 }); }
  if (!res.ok) {
    const error = await twilioError(res);
    await db.prepare("UPDATE outbound_calls SET status = 'failed', error = ?, ended_at = ? WHERE id = ?").bind(error.slice(0, 500), nowIso(), id).run();
    fail(400, error);
  }
  const sid = ((await res.json()) as { sid?: string }).sid ?? null;
  await db.prepare('UPDATE outbound_calls SET call_sid = ? WHERE id = ?').bind(sid, id).run();
  return id;
}

export const getOutbound = (env: Env, id: string) => env.DB.prepare('SELECT * FROM outbound_calls WHERE id = ?').bind(id).first<OutboundRow>();

/** Ends the call record once (later reports for the same call change nothing). */
export async function endOutbound(env: Env, id: string, status: string, talkSeconds?: number) {
  await env.DB.prepare('UPDATE outbound_calls SET status = ?, talk_seconds = COALESCE(?, talk_seconds), ended_at = ? WHERE id = ? AND ended_at IS NULL')
    .bind(status, talkSeconds ?? null, nowIso(), id).run();
  await logOutboundAttempt(env, id);
}

const mins = (s: number) => (s < 60 ? `${s} sec` : `${Math.round(s / 60)} min`);
/** Puts the call on the PNC's contact history (calls that never got past the staff member's own cell aren't logged). */
export async function logOutboundAttempt(env: Env, id: string) {
  const o = await getOutbound(env, id);
  if (!o?.pnc_id || o.attempt_id || !o.ended_at) return;
  const talk = o.talk_seconds ?? 0;
  const [outcome, what] = o.status === 'ended' && talk > 0 ? ['Reached', `talked ${mins(talk)}`]
    : o.status === 'busy' ? ['No answer', 'the line was busy']
    : o.status === 'no-answer' || o.status === 'ended' ? ['No answer', 'no answer'] : [null, ''];
  if (!outcome) return;
  const attemptId = newId();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO attempts (id, pnc_id, at, method, outcome, notes, actor_id, created_at, direction) VALUES (?, ?, ?, 'Call', ?, ?, ?, ?, 'out')`)
      .bind(attemptId, o.pnc_id, o.started_at, outcome, `Outgoing call from Momentum: ${what}.`, o.member_id, nowIso()),
    env.DB.prepare('UPDATE outbound_calls SET attempt_id = ? WHERE id = ?').bind(attemptId, id),
  ]);
}
