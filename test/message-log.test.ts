import { env } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';

// Message tracker: calls, voicemails and emails that aren't PNCs. Made-up data only.
const OWNER = 'owner@example.test';
type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: (type.includes('json') ? await res.json() : await res.text()) as Json };
}
const get = (u: string, p: string) => call(u, 'GET', p);
const post = (u: string, p: string, b: unknown = {}) => call(u, 'POST', p, b);
const put = (u: string, p: string, b: unknown) => call(u, 'PUT', p, b);
const del = (u: string, p: string) => call(u, 'DELETE', p, {});
let seq = 0;
async function addMember(role: 'Member' | 'Administrator', divisions: string[]) {
  const email = `msg-${role.toLowerCase()}-${++seq}@example.test`;
  const r = await post(OWNER, '/api/members', { name: `Msg ${role} ${seq}`, email, role, divisions });
  expect(r.status).toBe(201);
  return { id: r.data.id as string, email };
}
const msg = (forMemberId: string, extra: Json = {}) => ({
  receivedAt: '2026-11-02T14:30:00.000Z', channel: 'Voicemail', fromName: 'Sample Caller', fromType: 'Opposing counsel', organization: 'Sample LLP',
  phone: '555-0100', regarding: 'TEST-001', message: 'Please call back about the sample motion.', forMemberId, ...extra,
});
const alerts = async (u: string) => { const d = (await get(u, '/api/attention')).data; return ((d.alerts ?? d) as Json[]).filter(x => String(x.key).startsWith('msg:')); };

beforeEach(async () => { await get(OWNER, '/api/me'); });

describe('message tracker', () => {
  it('logs a message for someone, alerts them, and closes when answered', async () => {
    const reception = await addMember('Member', ['jdco']);
    const lawyer = await addMember('Member', ['jdco']);
    const outsider = await addMember('Member', ['accounting']);

    expect((await get(outsider.email, '/api/message-log')).status).toBe(403);
    expect((await post(reception.email, '/api/message-log', msg(outsider.id))).status).toBe(400);
    expect((await post(reception.email, '/api/message-log', msg(lawyer.id, { message: '' }))).status).toBe(400);
    expect((await post(reception.email, '/api/message-log', msg(lawyer.id, { receivedAt: new Date(Date.now() + 86400000).toISOString() }))).status).toBe(400);
    expect((await post(reception.email, '/api/message-log', msg(lawyer.id, { status: 'Responded' }))).status).toBe(400);

    const r = await post(reception.email, '/api/message-log', msg(lawyer.id, { urgency: 'Urgent', respondBy: '2020-01-01' }));
    expect(r.status).toBe(201);
    const id = r.data.id as string;

    const mine = (await get(lawyer.email, '/api/message-log?view=mine')).data;
    expect(mine.counts.mine).toBe(1);
    expect(mine.messages[0]).toMatchObject({ id, fromName: 'Sample Caller', status: 'Open', forName: expect.stringMatching(/^Msg Member/) });
    expect((await get(reception.email, '/api/message-log?view=mine')).data.messages).toHaveLength(0);
    expect((await get(reception.email, '/api/message-log')).data.messages.some((x: Json) => x.id === id)).toBe(true);

    const a = await alerts(lawyer.email);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ kind: 'Message overdue', title: 'Voicemail from Sample Caller', link: `message/${id}` });
    expect(await alerts(reception.email)).toHaveLength(0);

    // Closing goes through Mark answered, so the answer is recorded.
    let m = (await get(lawyer.email, `/api/message-log/${id}`)).data.message;
    expect((await put(lawyer.email, `/api/message-log/${id}`, { ...msg(lawyer.id), status: 'Responded', rev: m.rev })).status).toBe(400);
    expect((await post(lawyer.email, `/api/message-log/${id}/answer`, { status: 'Responded', rev: m.rev })).status).toBe(400);
    expect((await post(lawyer.email, `/api/message-log/${id}/answer`, { status: 'No response needed', rev: m.rev })).status).toBe(400);
    expect((await post(lawyer.email, `/api/message-log/${id}/answer`, { status: 'Responded', responseMethod: 'Phone call', responseNotes: 'Called back.', rev: m.rev })).status).toBe(200);
    expect((await post(lawyer.email, `/api/message-log/${id}/answer`, { status: 'Responded', responseMethod: 'Phone call', rev: m.rev })).status).toBe(409);

    m = (await get(lawyer.email, `/api/message-log/${id}`)).data.message;
    expect(m).toMatchObject({ status: 'Responded', responseMethod: 'Phone call', responseNotes: 'Called back.', respondedByName: expect.stringMatching(/^Msg Member/) });
    expect(await alerts(lawyer.email)).toHaveLength(0);
    expect((await get(lawyer.email, '/api/message-log?view=done')).data.messages.some((x: Json) => x.id === id)).toBe(true);
    expect((await get(lawyer.email, '/api/message-log')).data.messages.some((x: Json) => x.id === id)).toBe(false);

    // Reopening clears who answered it.
    expect((await put(reception.email, `/api/message-log/${id}`, { ...msg(lawyer.id), status: 'In progress', rev: m.rev })).status).toBe(200);
    m = (await get(lawyer.email, `/api/message-log/${id}`)).data.message;
    expect(m).toMatchObject({ status: 'In progress', respondedAt: null });
    expect((await alerts(lawyer.email))[0].kind).toBe('Message for you');
  });

  it('lets only Jasmine delete a message', async () => {
    const staff = await addMember('Member', ['jdco']);
    const admin = await addMember('Administrator', ['jdco']);
    const id = (await post(staff.email, '/api/message-log', msg(staff.id, { channel: 'Email', email: 'sender@example.test' }))).data.id;
    expect((await del(staff.email, `/api/message-log/${id}`)).status).toBe(403);
    expect((await del(admin.email, `/api/message-log/${id}`)).status).toBe(403);
    expect((await del(OWNER, `/api/message-log/${id}`)).status).toBe(200);
    expect((await get(staff.email, `/api/message-log/${id}`)).status).toBe(404);
  });
});
