import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { phoneClock, recordingFetch, saveRecording } from '../src/worker/phone/engine';
import { twilioSignature } from '../src/worker/phone/twilio';
import { env } from './env';

// Made-up people, numbers, keys and callers only.
const TOKEN = 'testtwiliotoken0123456789abcdefghijklmno';
env.PHONE_WEBHOOK_TOKEN = TOKEN;
env.TWILIO_ACCOUNT_SID = 'ACzztest00000000000000000000000000';
env.TWILIO_AUTH_TOKEN = 'zztest-twilio-auth-token';
const OWNER = 'owner@example.test';
const STAFF = { nerissa: 'tw-nerissa@example.test', jomel: 'tw-jomel@example.test', rachelle: 'tw-rachelle@example.test' };
const TRIAL = '+16475550199';
const ids: Record<string, string> = {};
let firstCall = '';
type Json = Record<string, any>;
const at = (hhmm: string, day = '2026-12-07') => new Date(`${day}T${hhmm}:00-05:00`);

async function call(user: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-dev-user': user, origin: 'http://localhost' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  return { status: res.status, data: (await res.json()) as Json };
}
/** What Twilio sends: a form post signed with the Auth Token over the full address and the sorted fields. */
async function tw(path: string, body: Record<string, string>, token = env.TWILIO_AUTH_TOKEN!) {
  const url = `http://localhost/hooks/phone/${TOKEN}/${path}`;
  const sig = twilioSignature(token, url, Object.entries(body));
  const res = await app.request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig }, body: new URLSearchParams(body).toString() }, env);
  return { status: res.status, text: await res.text() };
}
const post = async (path: string, body: Record<string, string>) => (await tw(path, body)).text;
const attr = (xml: string, name: string) => new RegExp(`${name}="([^"]+)"`).exec(xml)?.[1].replace(/&amp;/g, '&').replace(`http://localhost/hooks/phone/${TOKEN}/`, '') ?? '';
const cell = (xml: string) => /<Number[^>]*>([^<]+)<\/Number>/.exec(xml)?.[1];
const row = (sid: string) => (env.DB as any).raw.prepare('SELECT * FROM calls WHERE call_sid = ?').get(sid) as Json;

beforeAll(async () => {
  for (const [key, email] of Object.entries(STAFF)) ids[key] = (await call(OWNER, 'POST', '/api/members', { name: `${key} Sample`, email, role: 'Member', divisions: ['jdco'] })).data.id;
  const s = (await call(OWNER, 'GET', '/api/phone/settings')).data.settings;
  const cells: Record<string, string> = { nerissa: '(416) 555-0101', jomel: '416-555-0102' };
  const next = {
    ...s, rev: undefined, updatedAt: undefined, timezone: undefined, aiAssistantId: 'assistant-test',
    people: s.people.map((p: Json) => ({ ...p, memberId: ids[p.key], cell: cells[p.key] ?? '' })),
    lines: { ontario: { ...s.lines.ontario, number: '(416) 555-0100', otherNumbers: [TRIAL] }, alberta: { ...s.lines.alberta, number: '403-555-0100' } },
  };
  const r = await call(OWNER, 'PUT', '/api/phone/settings', { settings: next, rev: 0 });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
});

describe('Twilio phones', () => {
  it('signs exactly as Twilio does (the example from Twilio’s own library tests)', () => {
    const params = Object.entries({ CallSid: 'CA1234567890ABCDE', Caller: '+14158675309', Digits: '1234', From: '+14158675309', To: '+18005551212' });
    expect(twilioSignature('12345', 'https://mycompany.com/myapp.php?foo=1&bar=2', params)).toBe('RSOYDt4T1cUTdK1PDd93/VVr8B8=');
  });

  it('saves each person’s cell and reports Twilio as set up', async () => {
    const d = (await call(OWNER, 'GET', '/api/phone/settings')).data;
    expect(d.settings.people.find((p: Json) => p.key === 'jomel').cell).toBe('+14165550102');
    expect(d.setup.twilio).toBe(true);
  });

  it('refuses a request with a bad Twilio signature, or when the Auth Token isn’t set', async () => {
    expect((await tw('inbound', { CallSid: 'CAbad', From: '+16475551111', To: TRIAL }, 'wrong-token')).status).toBe(401);
    const saved = env.TWILIO_AUTH_TOKEN;
    env.TWILIO_AUTH_TOKEN = undefined;
    expect((await tw('inbound', { CallSid: 'CAbad', From: '+16475551111', To: TRIAL }, saved)).status).toBe(401);
    env.TWILIO_AUTH_TOKEN = saved;
    expect(row('CAbad')).toBeUndefined();
  });

  it('rings the cell of whoever is on shift, and counts it answered only once they press 1', async () => {
    phoneClock.now = () => at('12:00');
    const x = await post('inbound', { CallSid: 'CA1', From: '+16475551111', To: TRIAL, AccountSid: env.TWILIO_ACCOUNT_SID! });
    expect(cell(x)).toBe('+14165550102');
    expect(x).not.toContain('<Sip');
    expect(x).not.toContain('fromDisplayName');
    await post(attr(x, 'statusCallback'), { CallStatus: 'in-progress' });
    expect(row('CA1').answered_by).toBeNull();
    const screen = await post(attr(x, 'url'), { CallSid: 'CAchild1' });
    expect(screen).toContain('Momentum Ontario call. Press 1 to answer.');
    expect(await post(attr(screen, 'action'), { Digits: '1' })).toMatch(/<Response><\/Response>/);
    expect(row('CA1')).toMatchObject({ outcome: 'answered', answered_by: 'jomel', answered_member_id: ids.jomel });
    firstCall = x;   // Jomel stays on this call for the next test
  });

  it('moves on when a cell’s own voicemail picks up, then takes a Twilio voicemail with a transcript', async () => {
    const x = await post('inbound', { CallSid: 'CA2', From: '+16475552222', To: TRIAL });
    expect(cell(x)).toBe('+14165550101');   // Jomel is on CA1, so Nerissa rings
    expect(await post(attr(await post(attr(x, 'url'), {}), 'action'), {})).toContain('<Hangup/>');   // no key pressed
    const after = await post(attr(x, 'action'), { DialCallStatus: 'completed', DialCallDuration: '30' });
    expect(row('CA2').answered_by).toBeNull();
    expect(after).toContain('<Record');
    expect(after).toContain('transcribe="true"');
    expect(after).not.toContain('transcription=');

    const seen: { url: string; auth?: string }[] = [];
    recordingFetch.fetch = async (url: string, init?: RequestInit) => {
      seen.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.authorization });
      return seen.length === 1 ? new Response(null, { status: 302, headers: { location: 'https://media.twiliocdn.com/zztest/RE1.mp3' } })
        : new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'audio/mpeg' } });
    };
    const rec = `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Recordings/REzztest1`;
    await post(`voicemail-recording?call=CA2`, { RecordingUrl: rec, RecordingDuration: '20' });
    const id = row('CA2').id;
    await saveRecording(env, id);
    expect(row('CA2')).toMatchObject({ outcome: 'voicemail', recording_status: 'Saved' });
    expect(seen[0].url).toBe(`${rec}.mp3`);
    expect(seen[0].auth).toMatch(/^Basic /);
    expect(seen[1]).toEqual({ url: 'https://media.twiliocdn.com/zztest/RE1.mp3', auth: undefined });

    await post('voicemail-transcript?call=CA2', { TranscriptionText: 'ZZTEST please call me back', TranscriptionStatus: 'completed' });
    expect(row('CA2').transcript).toBe('ZZTEST please call me back');
  });

  it('won’t follow a recording redirect to another site', async () => {
    const x = await post('inbound', { CallSid: 'CA3', From: '+16475553333', To: TRIAL });
    await post(attr(x, 'action'), { DialCallStatus: 'no-answer' });
    recordingFetch.fetch = async () => new Response(null, { status: 302, headers: { location: 'https://example.test/steal' } });
    await post('voicemail-recording?call=CA3', { RecordingUrl: 'https://api.twilio.com/2010-04-01/Accounts/AC1/Recordings/RE3', RecordingDuration: '9' });
    await saveRecording(env, row('CA3').id);
    expect(row('CA3')).toMatchObject({ recording_status: 'Failed' });
    expect(row('CA3').recording_error).toContain('redirected');
  });

  it('sends after-hours Twilio callers to voicemail (the AI assistant is Telnyx only)', async () => {
    phoneClock.now = () => at('22:00');
    const x = await post('inbound', { CallSid: 'CA4', From: '+16475554444', To: TRIAL });
    expect(x).toContain('<Record');
    expect(x).not.toContain('AIAssistant');
  });

  it('records the end of the call from Twilio’s status callback', async () => {
    expect(await post(attr(firstCall, 'action'), { DialCallStatus: 'completed', DialCallDuration: '95' })).toContain('<Hangup/>');
    await post('call-status', { CallSid: 'CA1', CallStatus: 'completed', CallDuration: '120' });
    expect(row('CA1').ended_at).toBeTruthy();
  });
});
