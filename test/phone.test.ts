import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { outbox } from '../src/worker/email/mail';
import { phoneClock, recordingFetch } from '../src/worker/phone/engine';
import { emailIntake } from '../src/worker/phone/intake';
import { contactDeadline, intakeMetrics, runPhoneReports } from '../src/worker/phone/reports';
import { decideRoute, localTime, normalizeNumber, ringOrder, type Route } from '../src/worker/phone/routing';
import { addDays, mondayOf, nyInstant } from '../src/shared/time';
import { DEFAULT_PHONE_SETTINGS as config } from '../src/worker/phone/settings';
import { env } from './env';

// Made-up people, numbers and callers only.
const TOKEN = 'testphonetoken0123456789abcdefghijklmnop';
env.PHONE_WEBHOOK_TOKEN = TOKEN;
const OWNER = 'owner@example.test';
const STAFF = { nerissa: 'ph-nerissa@example.test', jomel: 'ph-jomel@example.test', rachelle: 'ph-rachelle@example.test' };
const OUTSIDER = 'ph-out@example.test';
const ids: Record<string, string> = {};
type Json = Record<string, any>;

/* ---------------- Ported from the reference: test/routing.test.js ---------------- */

// Monday Dec 7, 2026, Eastern (standard time, UTC-5)
const at = (hhmm: string, day = '2026-12-07', offset = '-05:00') => new Date(`${day}T${hhmm}:00${offset}`);
const who = (r: Route) => (r.mode === 'live' ? `${r.primary}>${r.backup ?? 'voicemail'}` : `after:${r.reason}`);

describe('Routing (ported from the reference)', () => {
  const cases = [
    // time,   ontario,                 alberta
    ['07:59', 'after:closed', 'after:closed'],
    ['08:00', 'nerissa>voicemail', 'nerissa>rachelle'],
    ['10:59', 'nerissa>voicemail', 'nerissa>rachelle'],
    ['11:00', 'jomel>nerissa', 'jomel>rachelle'],
    ['16:59', 'jomel>nerissa', 'jomel>rachelle'],
    ['17:00', 'jomel>rachelle', 'jomel>rachelle'],
    ['19:59', 'jomel>rachelle', 'jomel>rachelle'],
    ['20:00', 'after:closed', 'after:closed'],
  ];
  for (const [t, on, ab] of cases) {
    it(`Monday ${t} ET: Ontario ${on}, Alberta ${ab}`, () => {
      expect(who(decideRoute(config, 'ontario', at(t)))).toBe(on);
      expect(who(decideRoute(config, 'alberta', at(t)))).toBe(ab);
    });
  }

  it('Weekends go to the AI agent all day', () => {
    expect(who(decideRoute(config, 'ontario', at('12:00', '2026-12-12')))).toBe('after:closed');
    expect(who(decideRoute(config, 'alberta', at('12:00', '2026-12-13')))).toBe('after:closed');
  });

  it('Holidays go to the AI agent', () => {
    const c = { ...config, holidays: { ontario: ['2026-12-07'], alberta: [] } };
    expect(who(decideRoute(c, 'ontario', at('12:00')))).toBe('after:holiday');
    expect(who(decideRoute(c, 'alberta', at('12:00')))).toBe('jomel>rachelle');
  });

  it('Shift times hold across the daylight-saving change (March 2027)', () => {
    // March 15, 2027 is daylight time (UTC-4): 08:00 and 19:30 Eastern are 12:00 and 23:30 UTC.
    expect(who(decideRoute(config, 'ontario', at('08:00', '2027-03-15', '-04:00')))).toBe('nerissa>voicemail');
    expect(who(decideRoute(config, 'ontario', at('19:30', '2027-03-15', '-04:00')))).toBe('jomel>rachelle');
    // and 07:30 daylight time is still before the morning shift
    expect(who(decideRoute(config, 'ontario', at('07:30', '2027-03-15', '-04:00')))).toBe('after:closed');
  });

  it('A busy primary is skipped straight to the backup', () => {
    const r = decideRoute(config, 'ontario', at('12:00'));
    if (r.mode !== 'live') throw new Error('expected live');
    expect(ringOrder(r, a => a === 'jomel')).toEqual({ order: ['nerissa'], skipped: ['jomel'] });
  });

  it('Both busy means voicemail', () => {
    const r = decideRoute(config, 'alberta', at('12:00'));
    if (r.mode !== 'live') throw new Error('expected live');
    expect(ringOrder(r, () => true).order).toEqual([]);
  });

  it('Normalizes numbers in any format', () => {
    expect(['(416) 555-0100', '416.555.0100', '1-416-555-0100', '+14165550100', 'sip:+14165550100@sip.telnyx.com'].map(normalizeNumber)).toEqual(Array(5).fill('+14165550100'));
  });
});

/* ---------------- Momentum: webhooks, records, matching ---------------- */

async function call(user: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-dev-user': user, origin: 'http://localhost' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: (type.includes('json') ? await res.json() : { text: await res.text() }) as Json };
}
/** What Telnyx sends: a server-to-server form post. */
async function hook(path: string, body: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await app.request(`/hooks/phone/${TOKEN}/${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(body).toString() }, env);
  return { status: res.status, text: await res.text() };
}
const post = async (path: string, body: Record<string, string>) => (await hook(path, body)).text;
const follow = (xml: string) => /action="([^"]+)"/.exec(xml)?.[1].replace(/&amp;/g, '&').replace(`http://localhost/hooks/phone/${TOKEN}/`, '') ?? '';
const ringing = (xml: string) => /<Sip[^>]*>sip:([^@]+)@/.exec(xml)?.[1];
const row = (sid: string) => (env.DB as any).raw.prepare('SELECT * FROM calls WHERE call_sid = ?').get(sid) as Json;
const historyOf = async (pncId: string) => (await call(OWNER, 'GET', `/api/pncs/${pncId}`)).data.attempts as Json[];
const until = async (check: () => boolean) => { for (let i = 0; i < 50 && !check(); i++) await new Promise(r => setTimeout(r, 10)); };
const audio = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4]);

beforeAll(async () => {
  ids.owner = (await call(OWNER, 'GET', '/api/me')).data.member.id;
  for (const [key, email] of Object.entries(STAFF)) {
    const r = await call(OWNER, 'POST', '/api/members', { name: `${key[0].toUpperCase()}${key.slice(1)} Sample`, email, role: 'Member', divisions: ['jdco'] });
    expect(r.status).toBe(201);
    ids[key] = r.data.id;
  }
  ids.out = (await call(OWNER, 'POST', '/api/members', { name: 'Out Sample', email: OUTSIDER, role: 'Member', divisions: ['marketing'] })).data.id;
  // A PNC and a client whose numbers were typed in different formats.
  ids.pnc1 = (await call(OWNER, 'POST', '/api/pncs', { name: 'Caller One', phone: '(647) 555-1111', status: 'New', data: { intakeStaffId: ids.owner } })).data.id;
  ids.pnc2 = (await call(OWNER, 'POST', '/api/pncs', { name: 'Caller Two', phone: '647.555.2222', status: 'Contacting', data: { intakeStaffId: ids.owner } })).data.id;
  ids.client = (await call(OWNER, 'POST', '/api/clients', { lastName: 'Sample', firstName: 'Client', phone: '1-403-555-3333' })).data.id;
  recordingFetch.fetch = async () => new Response(audio, { headers: { 'content-type': 'audio/mpeg' } });
});

describe('Phone settings', () => {
  it('are for administrators, and link each person to a staff member and their SIP username', async () => {
    const got = await call(OWNER, 'GET', '/api/phone/settings');
    expect(got.status).toBe(200);
    const s = got.data.settings;
    expect(s.ringSeconds).toBe(20);
    expect(s.shifts.map((x: Json) => x.primary)).toEqual(['nerissa', 'jomel', 'jomel']);
    const next = {
      ...s, rev: undefined, updatedAt: undefined, timezone: undefined,
      people: s.people.map((p: Json) => ({ ...p, memberId: ids[p.key] })),
      lines: { ontario: { ...s.lines.ontario, number: '(416) 555-0100' }, alberta: { ...s.lines.alberta, number: '403-555-0100' } },
      aiAssistantId: 'assistant-test',
    };
    const sipUsernames = { [ids.nerissa]: 'momentumnerissa', [ids.jomel]: 'momentumjomel', [ids.rachelle]: 'momentumrachelle' };
    expect((await call(STAFF.jomel, 'PUT', '/api/phone/settings', { settings: next, sipUsernames, rev: 0 })).status).toBe(403);
    expect((await call(STAFF.jomel, 'GET', '/api/phone/settings')).status).toBe(403);
    const bad = await call(OWNER, 'PUT', '/api/phone/settings', { settings: { ...next, shifts: [{ ...s.shifts[0], primary: 'nobody' }] }, sipUsernames, rev: 0 });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toContain('nobody');
    expect((await call(OWNER, 'PUT', '/api/phone/settings', { settings: next, sipUsernames, rev: 0 })).status).toBe(200);
    const saved = (await call(OWNER, 'GET', '/api/phone/settings')).data;
    expect(saved.settings.lines.ontario.number).toBe('+14165550100');
    expect(saved.staff.find((m: Json) => m.id === ids.jomel).sipUsername).toBe('momentumjomel');
    expect((await call(OWNER, 'PUT', '/api/phone/settings', { settings: next, sipUsernames, rev: 0 })).status).toBe(409);
  });
});

describe('Webhooks', () => {
  it('refuse a wrong token, a bad signature, and unsigned requests once signatures are required', async () => {
    const wrong = await app.request('/hooks/phone/wrongtoken0123456789abcdefghijklmnopq/inbound', { method: 'POST', body: 'CallSid=x' }, env);
    expect(wrong.status).toBe(404);
    expect((await hook('inbound', { CallSid: 'sig', From: '+16475550000', To: '+14165550100' }, { 'telnyx-signature-ed25519': 'bad', 'telnyx-timestamp': String(Math.floor(Date.now() / 1000)) })).status).toBe(401);
    expect(row('sig')).toBeUndefined();
  });
});

describe('Call flows (ported from the reference, with Momentum records)', () => {
  it('Midday Ontario call: Jomel answers; the call lands on the matching PNC', async () => {
    phoneClock.now = () => at('12:00');
    const x = await post('inbound', { CallSid: 'c1', From: '+16475551111', To: '+14165550100' });
    expect(ringing(x)).toBe('momentumjomel');
    expect(x).toContain('timeout="20"');
    expect(x).toContain('fromDisplayName="Momentum Ontario"');
    await post('leg-status?call=c1&agent=jomel', { CallStatus: 'in-progress' });
    expect(row('c1')).toMatchObject({ outcome: 'answered', answered_by: 'jomel', answered_member_id: ids.jomel, answered_role: 'primary', pnc_id: ids.pnc1 });
  });

  it('Second Ontario call while Jomel is on c1 rolls straight to Nerissa, then to voicemail', async () => {
    const x = await post('inbound', { CallSid: 'c2', From: '+16475552222', To: '+14165550100' });
    expect(ringing(x)).toBe('momentumnerissa');
    expect(row('c2').busy_skipped).toBe('jomel');
    const after = await post(follow(x), { DialCallStatus: 'no-answer' });
    expect(after).toMatch(/<Record/);
    // Telnyx may report the end of the call before the recording: first a missed call, then a voicemail.
    await post('call-status', { CallSid: 'c2', CallStatus: 'completed' });
    expect((await historyOf(ids.pnc2)).map(a => [a.direction, a.outcome])).toEqual([['in', 'Missed call']]);
    await post('voicemail-recording?call=c2', { RecordingUrl: 'https://api.telnyx.com/v2/recordings/sample.mp3', RecordingDuration: '24' });
    await post('voicemail-transcript?call=c2', { TranscriptionText: 'Sample message, please call back.' });
    const h = await historyOf(ids.pnc2);
    expect(h.map(a => [a.direction, a.method, a.outcome])).toEqual([['in', 'Voicemail', 'Left message']]);
    expect(h[0].actorName).toBeNull();
    await until(() => row('c2').recording_status === 'Saved');
    expect(row('c2')).toMatchObject({ outcome: 'voicemail', voicemail_box: 'ontario', voicemail_seconds: 24, recording_status: 'Saved', transcript: 'Sample message, please call back.' });
    // An inbound call doesn't move the PNC along (it stays Contacting).
    expect((await call(OWNER, 'GET', `/api/pncs/${ids.pnc2}`)).data.pnc.status).toBe('Contacting');
  });

  it('Alberta call while Jomel is busy rolls to Rachelle, who answers; it lands on the matching client', async () => {
    const x = await post('inbound', { CallSid: 'c3', From: '+14035553333', To: '+14035550100' });
    expect(ringing(x)).toBe('momentumrachelle');
    await post('leg-status?call=c3&agent=rachelle', { CallStatus: 'in-progress' });
    await post('leg-status?call=c3&agent=rachelle', { CallStatus: 'completed', CallDuration: '300' });
    expect(await post(follow(x), { DialCallStatus: 'completed', DialCallDuration: '300' })).toContain('<Hangup/>');
    await post('call-status', { CallSid: 'c3', CallStatus: 'completed' });
    expect(row('c3')).toMatchObject({ outcome: 'answered', answered_by: 'rachelle', answered_role: 'backup', talk_seconds: 300, client_id: ids.client, pnc_id: null });
  });

  it('Jomel finishes c1; the PNC history shows the answered inbound call', async () => {
    await post('leg-status?call=c1&agent=jomel', { CallStatus: 'completed', CallDuration: '420' });
    await post('call-status', { CallSid: 'c1', CallStatus: 'completed' });
    expect(row('c1').talk_seconds).toBe(420);
    const h = await historyOf(ids.pnc1);
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ direction: 'in', method: 'Call', outcome: 'Reached', actorName: 'Jomel Sample' });
    expect(h[0].notes).toContain('Momentum Ontario');
    expect((await call(OWNER, 'GET', `/api/pncs/${ids.pnc1}`)).data.pnc.status).toBe('New');
  });

  it('Caller hangs up while it rings: counted as missed, and a new caller becomes a New PNC assigned to intake', async () => {
    const x = await post('inbound', { CallSid: 'c4', From: '+19055554444', To: '+14165550100' });
    expect(ringing(x)).toBe('momentumjomel');
    await post('call-status', { CallSid: 'c4', CallStatus: 'completed' });
    expect(row('c4')).toMatchObject({ outcome: 'missed', pnc_created: 1, client_id: null });
    const p = (await call(OWNER, 'GET', `/api/pncs/${row('c4').pnc_id}`)).data;
    expect(p.pnc).toMatchObject({ name: 'Caller (905) 555-4444', phone: '(905) 555-4444', status: 'New', assignedStaffId: ids.jomel, createdBy: null, nextAction: 'Call back' });
    expect(p.pnc.data).toMatchObject({ contactMethod: 'Phone', createdFrom: 'Phone: missed call on Momentum Ontario', intakeStaffId: null });
    expect(p.attempts.map((a: Json) => a.outcome)).toEqual(['Missed call']);
    const legs = (env.DB as any).raw.prepare("SELECT result FROM call_legs l JOIN calls c ON c.id = l.call_id WHERE c.call_sid = 'c4'").all();
    expect(legs).toEqual([{ result: 'caller-hung-up' }]);
  });

  it('Morning Ontario overflow goes to general voicemail (no backup)', async () => {
    phoneClock.now = () => at('09:00');
    const x = await post('inbound', { CallSid: 'c5', From: '+14165555555', To: '+14165550100' });
    expect(ringing(x)).toBe('momentumnerissa');
    await post('leg-status?call=c5&agent=nerissa', { CallStatus: 'in-progress' });
    const y = await post('inbound', { CallSid: 'c6', From: '+14165556666', To: '+14165550100' });
    expect(y).toMatch(/<Record/);
    expect(y).toContain('Thank you for calling Momentum');
    await post('call-status', { CallSid: 'c6', CallStatus: 'completed' });
    await post('leg-status?call=c5&agent=nerissa', { CallStatus: 'completed', CallDuration: '95' });
    await post('call-status', { CallSid: 'c5', CallStatus: 'completed' });
    expect(row('c6')).toMatchObject({ outcome: 'missed', busy_skipped: 'nerissa', voicemail_box: 'ontario' });
  });

  it('After hours goes to the AI agent, and its message is kept on the call', async () => {
    phoneClock.now = () => at('21:30');
    const x = await post('inbound', { CallSid: 'c7', From: '+17805557777', To: '+14035550100' });
    expect(x).toMatch(/<AIAssistant id="assistant-test">/);
    const res = await app.request(`/hooks/phone/${TOKEN}/ai-message`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ caller_name: 'Sam Sample', callback_number: '780-555-7777', matter_type: 'Sample matter', urgent: 'no' }) }, env);
    expect((await res.json() as Json).ok).toBe(true);
    await post('call-status', { CallSid: 'c7', CallStatus: 'completed', CallDuration: '130' });
    expect(row('c7')).toMatchObject({ outcome: 'ai', talk_seconds: 130, shift: 'After hours' });
    expect(JSON.parse(row('c7').ai_message)).toMatchObject({ caller_name: 'Sam Sample', matter_type: 'Sample matter' });
  });

  it('A number not in the settings goes to Ontario voicemail', async () => {
    phoneClock.now = () => at('12:00');
    expect(await post('inbound', { CallSid: 'c8', From: '+16475558888', To: '+12125550199' })).toMatch(/<Record/);
    expect(row('c8')).toMatchObject({ line: 'ontario', route_mode: 'voicemail' });
  });

  it('Someone without a SIP username is skipped, not rung', async () => {
    (env.DB as any).raw.prepare('UPDATE members SET sip_username = ? WHERE id = ?').run('', ids.rachelle);
    phoneClock.now = () => at('09:30');
    const x = await post('inbound', { CallSid: 'c9', From: '+16475559999', To: '+14035550100' });
    expect(ringing(x)).toBe('momentumnerissa');
    expect(await post(follow(x), { DialCallStatus: 'no-answer' })).toMatch(/<Record/);   // Rachelle would be next
    (env.DB as any).raw.prepare('UPDATE members SET sip_username = ? WHERE id = ?').run('momentumrachelle', ids.rachelle);
  });
});

describe('Voicemail audio and call records', () => {
  it('play inside Momentum for JD Law staff only, and each play is logged', async () => {
    const c2 = row('c2');
    expect((await call(OUTSIDER, 'GET', `/api/phone/calls/${c2.id}/recording`)).status).toBe(403);
    const res = await app.request(`/api/phone/calls/${c2.id}/recording`, { headers: { 'x-dev-user': STAFF.jomel } }, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/mpeg');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(audio);
    const audit = (env.DB as any).raw.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'Played voicemail'").get() as { n: number };
    expect(audit.n).toBe(1);

    const list = (await call(STAFF.jomel, 'GET', `/api/phone/calls?pncId=${ids.pnc2}`)).data.calls;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ outcome: 'voicemail', hasRecording: true, lineName: 'Momentum Ontario', pncName: 'Caller Two' });
    const one = (await call(STAFF.jomel, 'GET', `/api/phone/calls/${c2.id}`)).data;
    expect(one.legs.map((l: Json) => [l.agent, l.result])).toEqual([['nerissa', 'no-answer']]);
    expect((await call(OUTSIDER, 'GET', `/api/phone/calls?clientId=${ids.client}`)).status).toBe(403);
    expect((await call(STAFF.rachelle, 'GET', `/api/phone/calls?clientId=${ids.client}`)).data.calls[0].answeredName).toBe('Rachelle Sample');
  });

  it('only copies recordings from Telnyx links', async () => {
    phoneClock.now = () => at('12:00');
    const x = await post('inbound', { CallSid: 'c10', From: '+16475551010', To: '+14165550100' });
    const y = await post(follow(x), { DialCallStatus: 'no-answer' });          // Jomel → Nerissa
    expect(await post(follow(y), { DialCallStatus: 'no-answer' })).toMatch(/<Record/);   // → voicemail
    await post('voicemail-recording?call=c10', { RecordingUrl: 'https://example.test/not-telnyx.mp3', RecordingDuration: '10' });
    await until(() => row('c10').recording_status === 'Failed');
    expect(row('c10').recording_error).toContain('isn’t a Telnyx');
  });

  it('can be moved to another PNC, which moves the history row too', async () => {
    const c6 = row('c6');
    expect((await call(STAFF.jomel, 'POST', `/api/phone/calls/${c6.id}/link`, { pncId: ids.pnc1 })).status).toBe(200);
    expect((await historyOf(ids.pnc1)).map(a => a.outcome)).toEqual(expect.arrayContaining(['Reached', 'Missed call']));
  });
});

describe('Staff contact attempts still work as before', () => {
  it('logs an outbound attempt by the staff member and moves New to Contacting', async () => {
    const r = await call(STAFF.jomel, 'POST', `/api/pncs/${ids.pnc1}/attempts`, { at: new Date(Date.now() - 60_000).toISOString(), method: 'Call', outcome: 'No answer', notes: '' });
    expect(r.status).toBe(201);
    const h = await historyOf(ids.pnc1);
    expect(h.find(a => a.direction === 'out')).toMatchObject({ actorName: 'Jomel Sample', outcome: 'No answer' });
    expect((await call(OWNER, 'GET', `/api/pncs/${ids.pnc1}`)).data.pnc.status).toBe('Contacting');
  });
});

/* ---------------- Phase 2: new callers, unmatched calls, intake alerts ---------------- */

describe('New callers and unmatched calls', () => {
  it('an answered call from an unknown number never becomes a PNC; it waits in Unmatched calls', async () => {
    expect(row('c5')).toMatchObject({ outcome: 'answered', pnc_id: null, client_id: null, pnc_created: 0 });
    const list = (await call(STAFF.jomel, 'GET', '/api/phone/unmatched')).data.calls as Json[];
    expect(list.map(c => c.fromNumber)).toContain('+14165555555');
    expect(list.map(c => c.fromNumber)).not.toContain('+16475551111');   // c1 matched a PNC
    expect((await call(OUTSIDER, 'GET', '/api/phone/unmatched')).status).toBe(403);
    // Create PNC: staff add it, then the call is linked and shows in its history.
    const made = await call(STAFF.jomel, 'POST', '/api/pncs', { name: 'Answered Sample', phone: '(416) 555-5555', status: 'New', data: { intakeStaffId: ids.jomel, contactMethod: 'Phone' } });
    expect((await call(STAFF.jomel, 'POST', `/api/phone/calls/${row('c5').id}/link`, { pncId: made.data.id })).status).toBe(200);
    expect((await historyOf(made.data.id)).map(a => [a.direction, a.outcome, a.actorName])).toEqual([['in', 'Reached', 'Nerissa Sample']]);
    expect((await call(STAFF.jomel, 'GET', '/api/phone/unmatched')).data.calls.map((c: Json) => c.id)).not.toContain(row('c5').id);
  });

  it('an unmatched call can be dismissed as not a client', async () => {
    phoneClock.now = () => at('12:00');
    const x = await post('inbound', { CallSid: 'v1', From: '+16135550101', To: '+14165550100', CallerName: 'SAMPLE SUPPLIES' });
    await post('leg-status?call=v1&agent=jomel', { CallStatus: 'in-progress' });
    await post('leg-status?call=v1&agent=jomel', { CallStatus: 'completed', CallDuration: '30' });
    await post(follow(x), { DialCallStatus: 'completed', DialCallDuration: '30' });
    await post('call-status', { CallSid: 'v1', CallStatus: 'completed' });
    const u = (await call(STAFF.jomel, 'GET', '/api/phone/unmatched')).data.calls.find((c: Json) => c.id === row('v1').id);
    expect(u.callerName).toBe('SAMPLE SUPPLIES');
    expect((await call(STAFF.jomel, 'POST', `/api/phone/calls/${row('v1').id}/dismiss`, {})).status).toBe(200);
    expect((await call(STAFF.jomel, 'GET', '/api/phone/unmatched')).data.calls.map((c: Json) => c.id)).not.toContain(row('v1').id);
  });

  it('a new caller who leaves a voicemail becomes a PNC, with the transcript in its summary', async () => {
    const x = await post('inbound', { CallSid: 'n1', From: '+12895550111', To: '+14165550100', CallerName: 'Pat Example' });
    const y = await post(follow(x), { DialCallStatus: 'no-answer' });
    await post(follow(y), { DialCallStatus: 'no-answer' });
    await post('voicemail-recording?call=n1', { RecordingUrl: 'https://api.telnyx.com/v2/recordings/n1.mp3', RecordingDuration: '30' });
    expect(row('n1').pnc_id).toBeNull();   // waits for the call to end
    await post('call-status', { CallSid: 'n1', CallStatus: 'completed' });
    await post('voicemail-transcript?call=n1', { TranscriptionText: 'Hi, sample question about a claim.' });
    const p = (await call(OWNER, 'GET', `/api/pncs/${row('n1').pnc_id}`)).data;
    expect(p.pnc).toMatchObject({ name: 'Pat Example', status: 'New', assignedStaffId: ids.jomel, nextAction: 'Call back: listen to the voicemail first' });
    expect(p.pnc.data.createdFrom).toBe('Phone: voicemail on Momentum Ontario');
    expect(p.pnc.data.summary).toContain('Hi, sample question about a claim.');
    expect(p.attempts.map((a: Json) => a.method)).toEqual(['Voicemail']);
    // Staff can edit it without naming who took an intake call yet, and "came in through" is kept.
    const e = p.pnc;
    const patch = { name: e.name, email: '', phone: e.phone, status: 'Contacting', urgency: 'Normal', caseType: '', assignedStaffId: ids.jomel, nextAction: e.nextAction, followUp: '', data: { ...e.data, intakeStaffId: null }, rev: e.rev };
    expect((await call(STAFF.jomel, 'PATCH', `/api/pncs/${e.id}`, patch)).status).toBe(200);
    expect((await call(OWNER, 'GET', `/api/pncs/${e.id}`)).data.pnc.data.createdFrom).toBe('Phone: voicemail on Momentum Ontario');
  });

  it('a missed call that turns out to be a voicemail updates the PNC it created', async () => {
    const x = await post('inbound', { CallSid: 'n2', From: '+12895550222', To: '+14165550100' });
    await post(follow(await post(follow(x), { DialCallStatus: 'no-answer' })), { DialCallStatus: 'no-answer' });
    await post('call-status', { CallSid: 'n2', CallStatus: 'completed' });
    const pncId = row('n2').pnc_id;
    expect((await call(OWNER, 'GET', `/api/pncs/${pncId}`)).data.pnc.data.createdFrom).toBe('Phone: missed call on Momentum Ontario');
    await post('voicemail-recording?call=n2', { RecordingUrl: 'https://api.telnyx.com/v2/recordings/n2.mp3', RecordingDuration: '12' });
    const p = (await call(OWNER, 'GET', `/api/pncs/${pncId}`)).data;
    expect(p.pnc.data.createdFrom).toBe('Phone: voicemail on Momentum Ontario');
    expect(p.attempts.map((a: Json) => a.method)).toEqual(['Voicemail']);
  });

  it('a second call from the same new caller lands on the PNC the first one created', async () => {
    const x = await post('inbound', { CallSid: 'n3', From: '+12895550222', To: '+14165550100' });
    expect(x).toContain('<Sip');
    await post('call-status', { CallSid: 'n3', CallStatus: 'completed' });
    expect(row('n3')).toMatchObject({ pnc_id: row('n2').pnc_id, pnc_created: 0 });
  });

  it('an after-hours AI message from a new caller fills in the PNC from what the agent collected', async () => {
    phoneClock.now = () => at('22:15');
    await post('inbound', { CallSid: 'n4', From: '+15195550333', To: '+14035550100' });
    const res = await app.request(`/hooks/phone/${TOKEN}/ai-message`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ caller_name: 'Robin Sample', callback_number: '(519) 555-0333', email: 'robin@example.test', location: 'Alberta', matter_type: 'Property insurance claim',
        details: 'Sample flood claim was denied.', best_time: 'Mornings', urgent: 'yes' }) }, env);
    expect(res.status).toBe(200);
    const pncId = row('n4').pnc_id;
    expect(pncId).toBeTruthy();
    await post('call-status', { CallSid: 'n4', CallStatus: 'completed', CallDuration: '200' });
    const p = (await call(OWNER, 'GET', `/api/pncs/${pncId}`)).data;
    expect(p.pnc).toMatchObject({ name: 'Robin Sample', email: 'robin@example.test', phone: '(519) 555-0333', caseType: 'Property insurance claim', urgency: 'Urgent', assignedStaffId: ids.jomel });
    expect(p.pnc.data).toMatchObject({ jurisdiction: 'Alberta', createdFrom: 'Phone: after-hours AI agent message on Momentum Alberta' });
    expect(p.pnc.data.summary).toContain('Sample flood claim was denied.');
    expect(p.pnc.data.summary).toContain('Best time to call back: Mornings');
    expect(p.attempts.map((a: Json) => [a.outcome, a.direction])).toEqual([['Left message', 'in']]);
    // The earlier after-hours caller (c7) got a PNC too when their message arrived.
    expect(row('c7').pnc_created).toBe(1);
  });

  it('an after-hours call with no message, or a blocked number with nothing to call back, creates nothing', async () => {
    await post('inbound', { CallSid: 'n5', From: '+15195550444', To: '+14035550100' });
    await post('call-status', { CallSid: 'n5', CallStatus: 'completed', CallDuration: '15' });
    expect(row('n5')).toMatchObject({ outcome: 'ai', pnc_id: null });
    phoneClock.now = () => at('12:00');
    await post('inbound', { CallSid: 'n6', From: 'anonymous', To: '+14165550100' });
    await post('call-status', { CallSid: 'n6', CallStatus: 'completed' });
    expect(row('n6')).toMatchObject({ outcome: 'missed', pnc_id: null });
  });
});

describe('Intake alerts', () => {
  const alertsFor = async (who: string) => JSON.stringify((await call(who, 'GET', '/api/attention')).data);

  it('go to the intake person in the attention centre until handled or called back', async () => {
    const jomel = await alertsFor(STAFF.jomel);
    expect(jomel).toContain('Missed call');
    expect(jomel).toContain('Voicemail');
    expect(jomel).toContain('After-hours message');
    expect(jomel).toContain('Robin Sample');
    expect(await alertsFor(STAFF.nerissa)).not.toContain('Robin Sample');
    // Marking it handled clears it; so does logging a contact attempt on the PNC.
    expect((await call(STAFF.jomel, 'POST', `/api/phone/calls/${row('n4').id}/handled`, { handled: true })).status).toBe(200);
    expect(await alertsFor(STAFF.jomel)).not.toContain('Robin Sample');
    expect(await alertsFor(STAFF.jomel)).toContain('Pat Example');
    await call(STAFF.jomel, 'POST', `/api/pncs/${row('n1').pnc_id}/attempts`, { at: new Date().toISOString(), method: 'Call', outcome: 'Reached', notes: '' });
    expect(await alertsFor(STAFF.jomel)).not.toContain('Pat Example');
  });

  it('are emailed to intake a minute after the call ends: once, with no recording, transcript or message', async () => {
    const db = (env.DB as any).raw;
    db.prepare('UPDATE calls SET ended_at = ? WHERE ended_at IS NOT NULL').run(new Date(Date.now() - 5 * 60_000).toISOString());
    outbox.length = 0;
    expect(await emailIntake(env)).toBeGreaterThan(0);
    const mails = outbox.filter(m => m.to === STAFF.jomel);
    const decode = (raw: string) => [...raw.matchAll(/base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/g)].map(m => Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8')).join(' ');
    const n2 = mails.find(m => m.subject.startsWith('Voicemail:') && decode(m.raw).includes('(289) 555-0222'));
    expect(n2).toBeTruthy();
    const c2 = mails.find(m => m.subject === 'Voicemail: Caller Two');
    expect(c2).toBeTruthy();
    expect(decode(c2!.raw)).not.toContain('Sample message, please call back');   // the transcript stays in Momentum
    expect(mails.some(m => m.subject === 'After-hours message: Robin Sample')).toBe(false);   // already handled
    expect(mails.some(m => m.subject.startsWith('Missed call:'))).toBe(true);
    expect(await emailIntake(env)).toBe(0);   // not sent twice
  });

  it('settings name the intake person, who must be one of the people listed', async () => {
    const s = (await call(OWNER, 'GET', '/api/phone/settings')).data.settings;
    const { rev, updatedAt: _u, timezone: _t, ...rest } = s;
    const bad = await call(OWNER, 'PUT', '/api/phone/settings', { settings: { ...rest, intakePerson: 'someone' }, rev });
    expect(bad.status).toBe(400);
    expect((await call(OWNER, 'PUT', '/api/phone/settings', { settings: { ...rest, alertEmails: ['intake@example.test'], notifyFromEmail: 'phones@example.test' }, rev })).status).toBe(200);
  });
});

/* ---------------- Phase 3: the Phone page, and the nightly and weekly reports ---------------- */

describe('PNC status and follow-up history', () => {
  it('records each status change and follow-up date from now on, whatever changed it', async () => {
    const db = (env.DB as any).raw;
    const id = (await call(OWNER, 'POST', '/api/pncs', { name: 'History Sample', phone: '', status: 'New', followUp: '2026-12-10', data: { intakeStaffId: ids.owner } })).data.id;
    db.prepare("UPDATE pncs SET status = 'Consult booked' WHERE id = ?").run(id);
    db.prepare("UPDATE pncs SET status = 'Consult booked', next_action = 'x' WHERE id = ?").run(id);   // same status: not a change
    db.prepare("UPDATE pncs SET follow_up = '2026-12-11' WHERE id = ?").run(id);
    db.prepare("UPDATE pncs SET follow_up = '' WHERE id = ?").run(id);
    const hist = db.prepare('SELECT from_status, to_status FROM pnc_status_history WHERE pnc_id = ? ORDER BY at, rowid').all(id);
    expect(hist).toEqual([{ from_status: null, to_status: 'New' }, { from_status: 'New', to_status: 'Consult booked' }]);
    expect(db.prepare('SELECT due_date FROM pnc_follow_ups WHERE pnc_id = ? ORDER BY set_at, rowid').all(id).map((r: Json) => r.due_date)).toEqual(['2026-12-10', '2026-12-11']);
  });
});

describe('Weekly intake numbers', () => {
  it('“contacted within 1 business day” skips weekends and holidays', () => {
    const none = new Set<string>();
    expect(contactDeadline('2026-11-06T20:00:00Z', none)).toBe('2026-11-10T05:00:00.000Z');   // Friday → end of Monday
    expect(contactDeadline('2026-11-06T20:00:00Z', new Set(['2026-11-09']))).toBe('2026-11-11T05:00:00.000Z');   // Monday holiday → end of Tuesday
    expect(contactDeadline('2026-11-03T03:00:00Z', none)).toBe('2026-11-04T05:00:00.000Z');   // 10 pm Monday Eastern → end of Tuesday
  });

  it('count new PNCs, contact, follow-ups, consults, retained and conversion for the week', async () => {
    const db = (env.DB as any).raw, s = (await call(OWNER, 'GET', '/api/phone/settings')).data.settings;
    const now = new Date('2026-12-06T17:00:00Z');
    const before = await intakeMetrics(env, '2026-11-02', s, now);
    expect(before.newPncs).toBe(0);
    const pnc = db.prepare("INSERT INTO pncs (id, name, status, case_type, next_action, follow_up, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    pnc.run('wk-a', 'Week A', 'Consult booked', 'Wills', '', '', '{"source":"Google"}', '2026-11-02T15:00:00Z', '2026-11-02T15:00:00Z');
    pnc.run('wk-b', 'Week B', 'Retained', 'Wills', '', '', '{"source":"Google"}', '2026-11-06T20:00:00Z', '2026-11-06T20:00:00Z');
    pnc.run('wk-c', 'Week C', 'Contacting', 'Estates', '', '2020-01-01', '{"source":"Referral"}', '2026-11-04T15:00:00Z', '2026-11-04T15:00:00Z');
    pnc.run('wk-d', 'Week D', 'New', '', 'Call', '', '{}', '2026-11-05T15:00:00Z', '2026-11-05T15:00:00Z');
    const attempt = db.prepare("INSERT INTO attempts (id, pnc_id, at, method, outcome, direction, created_at) VALUES (?, ?, ?, 'Call', 'Reached', ?, ?)");
    attempt.run('wk-a1', 'wk-a', '2026-11-03T21:00:00Z', 'out', '2026-11-03T21:00:00Z');   // next day: on time
    attempt.run('wk-b1', 'wk-b', '2026-11-09T17:00:00Z', 'out', '2026-11-09T17:00:00Z');   // Monday after a Friday: on time
    attempt.run('wk-c0', 'wk-c', '2026-11-05T15:00:00Z', 'in', '2026-11-05T15:00:00Z');    // they called us: doesn't count
    attempt.run('wk-c1', 'wk-c', '2026-11-06T15:00:00Z', 'out', '2026-11-06T15:00:00Z');   // two days later: late
    const hist = db.prepare('INSERT INTO pnc_status_history (id, pnc_id, at, from_status, to_status) VALUES (?, ?, ?, ?, ?)');
    hist.run('wk-h1', 'wk-a', '2026-11-03T22:00:00Z', 'New', 'Consult booked');
    hist.run('wk-h2', 'wk-b', '2026-11-04T22:00:00Z', 'New', 'Consult booked');
    hist.run('wk-h3', 'wk-b', '2026-11-05T22:00:00Z', 'Consult booked', 'Retained');
    hist.run('wk-h4', 'wk-d', '2026-11-10T15:00:00Z', 'New', 'Retained');   // the week after
    const fu = db.prepare('INSERT INTO pnc_follow_ups (id, pnc_id, due_date, set_at) VALUES (?, ?, ?, ?)');
    fu.run('wk-f1', 'wk-a', '2026-11-04', '2026-11-02T16:00:00Z');   // done (attempt on the 3rd)
    fu.run('wk-f2', 'wk-b', '2026-11-03', '2026-11-02T17:00:00Z');   // moved before it came due: not counted
    fu.run('wk-f3', 'wk-b', '2026-11-12', '2026-11-02T18:00:00Z');   // due the week after
    fu.run('wk-f4', 'wk-c', '2026-11-05', '2026-11-04T16:00:00Z');   // done (attempt on the 6th)
    fu.run('wk-f5', 'wk-d', '2026-11-06', '2026-11-05T16:00:00Z');   // not done
    const m = await intakeMetrics(env, '2026-11-02', s, now);
    expect(m).toMatchObject({ newPncs: 4, contacted: 2, late: 2, pending: 0, followUpsDue: 3, followUpsDone: 2, consults: 2, retained: 1, conversion: '25%' });
    expect(m.overdue - before.overdue).toBe(1);        // C: follow-up in the past, still open
    expect(m.noNextAction - before.noNextAction).toBe(2);   // A and C (B is retained)
    expect(m.byCaseType).toEqual([['Wills', 2], ['Estates', 1], ['Not recorded', 1]]);
    expect(m.bySource).toEqual([['Google', 2], ['Not recorded', 1], ['Referral', 1]]);
    const html = (await call(OWNER, 'GET', '/api/phone/reports/preview?kind=weekly&period=2026-11-04')).data.text as string;
    expect(html).toContain('Client intake (PNC tracker)');
    expect(html).toContain('Week of Monday, November 2, 2026');
    expect(html).toContain('recorded from');   // the history note: it began after this week
  });
});

// Calls are stamped with the real time, so these look at today (Eastern).
const TODAY = localTime(new Date(), 'America/Toronto').date;

describe('Phone page', () => {
  it('shows a day’s numbers by line and person, and the calls needing a call back, to JD Law staff only', async () => {
    const r = await call(STAFF.jomel, 'GET', `/api/phone/summary?date=${TODAY}`);
    expect(r.status).toBe(200);
    expect(r.data.summary.total.calls).toBeGreaterThan(5);
    expect(r.data.summary.byLine.map((l: Json) => l.key)).toEqual(['ontario', 'alberta']);
    expect(r.data.summary.people.map((p: Json) => p.key)).toEqual(['nerissa', 'jomel', 'rachelle']);
    expect(r.data.summary.people.find((p: Json) => p.key === 'jomel').answered).toBeGreaterThan(0);
    expect(Array.isArray(r.data.needsCallBack)).toBe(true);
    expect((await call(OUTSIDER, 'GET', '/api/phone/summary')).status).toBe(403);
    expect((await call(OUTSIDER, 'GET', '/api/phone/log')).status).toBe(403);
  });

  it('searches the call log by name or number, and filters by result', async () => {
    const q = async (qs: string) => (await call(STAFF.jomel, 'GET', `/api/phone/log?from=${TODAY}&to=${TODAY}&${qs}`)).data.calls as Json[];
    const byName = await q('q=Caller%20Two');
    expect(byName.length).toBeGreaterThan(0);
    expect(byName.every(c => c.pncName === 'Caller Two')).toBe(true);
    const byNumber = await q('q=555-2222');
    expect(byNumber.map(c => c.id).sort()).toEqual(byName.map(c => c.id).sort());
    expect((await q('outcome=voicemail')).every(c => c.outcome === 'voicemail')).toBe(true);
    expect(await q('q=%25')).toEqual([]);   // % is searched for, not a wildcard
    expect((await call(STAFF.jomel, 'GET', '/api/phone/log?from=2026-11-01&to=2026-11-02')).data.calls).toEqual([]);
  });

  it('downloads the log as a spreadsheet for administrators only, without transcripts, and logs it', async () => {
    expect((await call(STAFF.jomel, 'GET', `/api/phone/log.csv?from=${TODAY}&to=${TODAY}`)).status).toBe(403);
    const r = await call(OWNER, 'GET', `/api/phone/log.csv?from=${TODAY}&to=${TODAY}`);
    expect(r.status).toBe(200);
    expect(r.data.text).toContain('Caller Two');
    expect(r.data.text).not.toContain('Sample message, please call back');
    const audit = (env.DB as any).raw.prepare("SELECT entity FROM audit WHERE action = 'Downloaded call log' ORDER BY at DESC LIMIT 1").get();
    expect(audit.entity).toBe(`Calls ${TODAY} to ${TODAY}`);
  });
});

describe('Nightly and weekly emails', () => {
  const decode = (raw: string) => [...raw.matchAll(/base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/g)].map(m => Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8')).join(' ');

  it('are sent once each at their times, to the report recipients, with no transcripts or messages', async () => {
    outbox.length = 0;
    const at2 = (h: number, m = 0) => nyInstant(TODAY, h, m);
    expect(await runPhoneReports(env, at2(21, 5))).toBe(0);   // no recipients yet
    const s = (await call(OWNER, 'GET', '/api/phone/settings')).data.settings;
    const { rev, updatedAt: _u, timezone: _t, ...rest } = s;
    expect((await call(OWNER, 'PUT', '/api/phone/settings', { settings: { ...rest, reportEmails: ['reports@example.test'], nightlyTime: '21:00', weeklyDay: localTime(new Date(), 'America/Toronto').weekday, weeklyTime: '07:00' }, rev })).status).toBe(200);
    expect(await runPhoneReports(env, at2(6, 59))).toBe(0);
    expect(await runPhoneReports(env, at2(7))).toBe(1);   // Monday 7:00: last week's numbers
    expect(await runPhoneReports(env, at2(20, 59))).toBe(0);
    expect(await runPhoneReports(env, at2(21))).toBe(1);   // 9:00 pm: today's call log
    expect(await runPhoneReports(env, at2(23, 30))).toBe(0);   // not sent twice
    const mails = outbox.filter(m => m.to === 'reports@example.test');
    expect(mails.map(m => m.subject.split(',')[0])).toEqual(['Momentum weekly numbers', 'Momentum calls']);
    const nightly = decode(mails[1].raw);
    expect(nightly).toContain('By person');
    expect(nightly).toContain('Calls that need a call back');
    expect(nightly).toContain('(647) 555-2222 (Caller Two)');
    expect(nightly).not.toContain('Sample message, please call back');
    expect(nightly).not.toContain('Robin Sample said');
    const sent = (await call(OWNER, 'GET', '/api/phone/reports/sent')).data.sent as Json[];
    expect(sent.map(x => `${x.kind} ${x.period} ${x.status}`).sort()).toEqual([`nightly ${TODAY} Sent`, `weekly ${addDays(mondayOf(TODAY), -7)} Sent`]);
  });

  it('can be previewed and sent now by administrators only', async () => {
    expect((await call(STAFF.jomel, 'GET', `/api/phone/reports/preview?kind=nightly&period=${TODAY}`)).status).toBe(403);
    expect((await call(STAFF.jomel, 'POST', '/api/phone/reports/send', { kind: 'nightly', period: '2026-12-07' })).status).toBe(403);
    const p = await call(OWNER, 'GET', `/api/phone/reports/preview?kind=nightly&period=${TODAY}`);
    expect(p.status).toBe(200);
    expect(p.data.text).toContain('daily call log');
    outbox.length = 0;
    expect((await call(OWNER, 'POST', '/api/phone/reports/send', { kind: 'weekly', period: '2026-12-09' })).status).toBe(200);
    expect(outbox.map(m => m.subject)[0]).toContain('week of Mon, Dec 7');
  });
});

/* ---------------- Phase 4: going live ---------------- */

describe('Other numbers for a line (test numbers, and numbers being ported in)', () => {
  it('ring exactly like the line’s main number, and must not repeat another line’s number', async () => {
    const s = (await call(OWNER, 'GET', '/api/phone/settings')).data.settings;
    const { rev, updatedAt: _u, timezone: _t, ...rest } = s;
    expect(rest.lines.alberta.otherNumbers).toEqual([]);   // settings saved before this existed
    const clash = { ...rest, lines: { ...rest.lines, alberta: { ...rest.lines.alberta, otherNumbers: ['416-555-0100'] } } };
    expect((await call(OWNER, 'PUT', '/api/phone/settings', { settings: clash, rev })).status).toBe(400);
    const next = { ...rest, lines: { ...rest.lines, alberta: { ...rest.lines.alberta, otherNumbers: ['(587) 555-0177', ''] } } };
    expect((await call(OWNER, 'PUT', '/api/phone/settings', { settings: next, rev })).status).toBe(200);
    expect((await call(OWNER, 'GET', '/api/phone/settings')).data.settings.lines.alberta.otherNumbers).toEqual(['+15875550177']);
    phoneClock.now = () => at('12:00', '2026-12-08');
    const x = await post('inbound', { CallSid: 'p4-1', From: '+16475550901', To: '+15875550177' });
    expect(ringing(x)).toBe('momentumjomel');
    expect(row('p4-1')).toMatchObject({ line: 'alberta', route_mode: 'live' });
    await post('call-status', { CallSid: 'p4-1', CallStatus: 'completed' });
  });
});

describe('Deploys', () => {
  it('count only calls that are ringing or leaving a voicemail', async () => {
    const { execFileSync } = await import('node:child_process');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'phone-quiet-'));
    try {
      const path = join(dir, 'db.sqlite');
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(path);
      db.exec('CREATE TABLE calls (id TEXT, started_at TEXT, ended_at TEXT, answered_at TEXT, outcome TEXT)');
      const now = new Date().toISOString(), old = new Date(Date.now() - 3600_000).toISOString();
      const ins = db.prepare('INSERT INTO calls VALUES (?, ?, ?, ?, ?)');
      ins.run('ringing', now, null, null, null);
      ins.run('voicemail', now, null, null, 'voicemail');
      ins.run('answered', now, null, now, 'answered');
      ins.run('ai', now, null, null, 'ai');
      ins.run('ended', now, now, null, 'missed');
      ins.run('stale', old, null, null, null);
      db.close();
      const out = execFileSync(process.execPath, ['--no-warnings', 'deploy/phone-quiet.mjs'], { env: { ...process.env, DATABASE_PATH: path } }).toString().trim();
      expect(out).toBe('2');
      const none = execFileSync(process.execPath, ['--no-warnings', 'deploy/phone-quiet.mjs'], { env: { ...process.env, DATABASE_PATH: join(dir, 'missing.sqlite') } }).toString().trim();
      expect(none).toBe('0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
