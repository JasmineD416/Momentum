import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { resetTwilioNumbers, twilioApi } from '../src/worker/phone/outbound';
import { twilioSignature } from '../src/worker/phone/twilio';
import { env } from './env';

// Made-up people, numbers, keys and callers only.
const TOKEN = 'testoutboundtoken0123456789abcdefghijklm';
env.PHONE_WEBHOOK_TOKEN = TOKEN;
env.TWILIO_ACCOUNT_SID = 'ACzztestoutbound0000000000000000000';
env.TWILIO_AUTH_TOKEN = 'zztest-outbound-auth-token';
const OWNER = 'owner@example.test';
const STAFF = 'ob-staff@example.test', OUTSIDER = 'ob-out@example.test';
const TRIAL = '+16475550199', MY_CELL = '+14165550177';
const ids: Record<string, string> = {};
type Json = Record<string, any>;
const sent: { url: string; form: URLSearchParams }[] = [];
let callsReply: () => Response = () => Response.json({ sid: `CAzzout${sent.length}` }, { status: 201 });

async function call(user: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-dev-user': user, origin: 'http://localhost' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  return { status: res.status, data: (await res.json()) as Json };
}
const rel = (url: string) => url.replace(/&amp;/g, '&').replace(`http://localhost/hooks/phone/${TOKEN}/`, '');
async function tw(path: string, body: Record<string, string>, signed = true) {
  const url = `http://localhost/hooks/phone/${TOKEN}/${path}`;
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
  if (signed) headers['x-twilio-signature'] = twilioSignature(env.TWILIO_AUTH_TOKEN!, url, Object.entries(body));
  const res = await app.request(url, { method: 'POST', headers, body: new URLSearchParams(body).toString() }, env);
  return res.text();
}
const attr = (xml: string, name: string) => rel(new RegExp(`${name}="([^"]+)"`).exec(xml)?.[1] ?? '');
const row = (id: string) => (env.DB as any).raw.prepare('SELECT * FROM outbound_calls WHERE id = ?').get(id) as Json;

beforeAll(async () => {
  resetTwilioNumbers();
  twilioApi.fetch = async (url: string, init?: RequestInit) => {
    if (url.includes('/IncomingPhoneNumbers.json')) return Response.json({ incoming_phone_numbers: [{ phone_number: TRIAL }] });
    sent.push({ url, form: new URLSearchParams(String(init?.body ?? '')) });
    return callsReply();
  };
  ids.owner = (await call(OWNER, 'GET', '/api/me')).data.member.id;
  ids.staff = (await call(OWNER, 'POST', '/api/members', { name: 'Ob Staff', email: STAFF, role: 'Member', divisions: ['jdco'] })).data.id;
  await call(OWNER, 'POST', '/api/members', { name: 'Ob Outsider', email: OUTSIDER, role: 'Member', divisions: ['marketing'] });
  (env.DB as any).raw.prepare('UPDATE members SET mobile = ? WHERE id = ?').run('(416) 555-0177', ids.owner);
  const s = (await call(OWNER, 'GET', '/api/phone/settings')).data.settings;
  const next = { ...s, rev: undefined, updatedAt: undefined, timezone: undefined, lines: { ...s.lines, ontario: { ...s.lines.ontario, number: '(416) 555-0100', otherNumbers: [TRIAL] } } };
  expect((await call(OWNER, 'PUT', '/api/phone/settings', { settings: next, rev: 0 })).status).toBe(200);
  ids.pnc = (await call(OWNER, 'POST', '/api/pncs', { name: 'ZZTEST Outbound Caller', phone: '(647) 555-8888', status: 'New', data: { intakeStaffId: ids.owner } })).data.id;
});

describe('Outgoing calls through Twilio', () => {
  it('knows your cell (from the Staff directory) and that Twilio is ready; JD Law staff only', async () => {
    expect((await call(OWNER, 'GET', '/api/phone/outbound/setup')).data).toMatchObject({ ready: true, myCell: MY_CELL });
    expect((await call(STAFF, 'GET', '/api/phone/outbound/setup')).data.myCell).toBe('');
    expect((await call(OUTSIDER, 'POST', '/api/phone/outbound', { to: '6475558888' })).status).toBe(403);
  });

  it('refuses a bad number, and asks for your cell when Momentum doesn’t have it', async () => {
    expect((await call(OWNER, 'POST', '/api/phone/outbound', { to: '555-1234' })).status).toBe(400);
    const r = await call(STAFF, 'POST', '/api/phone/outbound', { to: '(647) 555-8888' });
    expect(r.status).toBe(400);
    expect(r.data.error).toContain('cell number');
    expect(sent).toHaveLength(0);
  });

  it('rings your cell, connects you after you press 1, and logs the call on the PNC', async () => {
    const r = await call(OWNER, 'POST', '/api/phone/outbound', { to: '(647) 555-8888', line: 'ontario' });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const { form } = sent[0];
    expect(form.get('To')).toBe(MY_CELL);
    expect(form.get('From')).toBe(TRIAL);
    expect(row(r.data.id)).toMatchObject({ status: 'calling-you', pnc_id: ids.pnc, call_sid: 'CAzzout1', to_number: '+16475558888' });

    // A request without Twilio's signature gets nothing.
    expect(await tw(rel(form.get('Url')!), {}, false)).toContain('<Hangup/>');
    const screen = await tw(rel(form.get('Url')!), { CallSid: 'CAzzout1' });
    expect(screen).toContain('Press 1 to connect');
    const dial = await tw(attr(screen, 'action'), { Digits: '1' });
    expect(dial).toContain(`callerId="${TRIAL}"`);
    expect(dial).toMatch(/<Number[^>]*>\+16475558888<\/Number>/);
    await tw(attr(dial, 'statusCallback'), { CallStatus: 'in-progress' });
    expect(row(r.data.id).status).toBe('connected');
    expect(await tw(attr(dial, 'action'), { DialCallStatus: 'completed', DialCallDuration: '95' })).toContain('<Hangup/>');
    await tw(rel(form.get('StatusCallback')!), { CallStatus: 'completed' });
    expect(row(r.data.id)).toMatchObject({ status: 'ended', talk_seconds: 95 });
    expect((await call(OWNER, 'GET', `/api/phone/outbound/${r.data.id}`)).data).toMatchObject({ status: 'ended', ended: true, talkSeconds: 95 });

    const attempts = (await call(OWNER, 'GET', `/api/pncs/${ids.pnc}`)).data.attempts as Json[];
    expect(attempts.filter(a => a.direction === 'out').map(a => [a.method, a.outcome])).toEqual([['Call', 'Reached']]);
    expect((await call(OWNER, 'GET', '/api/phone/outbound')).data.calls[0]).toMatchObject({ pncName: 'ZZTEST Outbound Caller', memberName: expect.any(String), status: 'ended' });
  });

  it('doesn’t place the call if you don’t answer, and logs nothing on the PNC', async () => {
    const r = await call(OWNER, 'POST', '/api/phone/outbound', { to: '647-555-8888', pncId: ids.pnc });
    await tw(rel(sent[1].form.get('StatusCallback')!), { CallStatus: 'no-answer' });
    expect(row(r.data.id)).toMatchObject({ status: 'you-missed' });
    expect(row(r.data.id).ended_at).toBeTruthy();
    const out = ((await call(OWNER, 'GET', `/api/pncs/${ids.pnc}`)).data.attempts as Json[]).filter(a => a.direction === 'out');
    expect(out).toHaveLength(1);
  });

  it('logs "No answer" when they don’t pick up', async () => {
    const r = await call(OWNER, 'POST', '/api/phone/outbound', { to: '647-555-8888' });
    const screen = await tw(rel(sent[2].form.get('Url')!), {});
    const dial = await tw(attr(screen, 'action'), { Digits: '1' });
    await tw(attr(dial, 'action'), { DialCallStatus: 'no-answer' });
    expect(row(r.data.id).status).toBe('no-answer');
    const out = ((await call(OWNER, 'GET', `/api/pncs/${ids.pnc}`)).data.attempts as Json[]).filter(a => a.direction === 'out');
    expect(out.map(a => a.outcome).sort()).toEqual(['No answer', 'Reached']);
  });

  it('shows Twilio’s own reason when it refuses the call (e.g. an unverified number on a trial)', async () => {
    callsReply = () => Response.json({ code: 21219, message: 'The number +14165550177 is unverified. Trial accounts may only make calls to verified numbers.' }, { status: 400 });
    const r = await call(OWNER, 'POST', '/api/phone/outbound', { to: '647-555-8888' });
    expect(r.status).toBe(400);
    expect(r.data.error).toContain('unverified');
    const last = (env.DB as any).raw.prepare('SELECT * FROM outbound_calls ORDER BY created_at DESC, rowid DESC LIMIT 1').get();
    expect(last).toMatchObject({ status: 'failed' });
  });

  it('lets staff see only their own calls', async () => {
    const id = (await call(OWNER, 'GET', '/api/phone/outbound')).data.calls[0].id;
    expect((await call(STAFF, 'GET', `/api/phone/outbound/${id}`)).status).toBe(404);
    expect((await call(STAFF, 'GET', '/api/phone/outbound')).data.calls).toEqual([]);
  });
});
