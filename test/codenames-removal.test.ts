import { beforeAll, describe, expect, it } from 'vitest';
import { horoscopeFor, STAR_SIGNS } from '../src/shared/horoscope';
import { app } from '../src/worker/index';
import { env } from './env';

// Made-up people only.
const OWNER = 'owner@example.test';
const ADMIN = 'cn-admin@example.test';
const ADMIN2 = 'cn-admin2@example.test';
const A = 'cn-ana@example.test';
const B = 'cn-ben@example.test';
type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
  const data = (res.headers.get('content-type') || '').includes('json') ? ((await res.json()) as Json) : ({} as Json);
  return { status: res.status, data };
}
const get = (u: string, p: string) => call(u, 'GET', p);
const post = (u: string, p: string, b: unknown = {}) => call(u, 'POST', p, b);
const patch = (u: string, p: string, b: unknown) => call(u, 'PATCH', p, b);
const ids: Record<string, string> = {};

beforeAll(async () => {
  await get(OWNER, '/api/me');
  for (const [email, name, role] of [[ADMIN, 'Cara Admin', 'Administrator'], [ADMIN2, 'Dan Admin', 'Administrator'], [A, 'Ana Sample', 'Member'], [B, 'Ben Sample', 'Member']]) {
    const r = await post(OWNER, '/api/members', { name, email, role, divisions: [] });
    expect(r.status).toBe(201);
    ids[email] = r.data.id;
  }
});

describe('Code names', () => {
  it('shows a code name in the directory and in messages, and keeps it unique', async () => {
    expect((await patch(A, '/api/me', { title: 'Law Clerk', codeName: 'Velvet Falcon' })).status).toBe(200);
    expect((await patch(B, '/api/me', { title: 'Coordinator', codeName: 'velvet falcon' })).status).toBe(409);
    expect((await patch(B, '/api/me', { title: 'Coordinator', codeName: 'Ana Sample' })).status).toBe(409); // someone's real name
    expect((await patch(B, '/api/me', { title: 'Coordinator', codeName: '<b>x</b>' })).status).toBe(400);

    const staff = (await get(B, '/api/staff')).data.staff as Json[];
    expect(staff.find(s => s.id === ids[A])).toMatchObject({ codeName: 'Velvet Falcon', name: 'Ana Sample', title: 'Law Clerk' });

    const chat = (await post(B, '/api/chat/direct', { memberIds: [ids[A]] })).data.id;
    await post(A, `/api/chat/${chat}/messages`, { body: 'Agent reporting in.' });
    const msgs = (await get(B, `/api/chat/${chat}/messages`)).data.messages as Json[];
    expect(msgs[0].memberName).toBe('Velvet Falcon');
    expect((await get(B, '/api/chat/unread')).data.latest.fromName).toBe('Velvet Falcon');
    const list = (await get(B, '/api/chat')).data.chats as Json[];
    expect(list.find(c => c.id === chat)!.members.map((p: Json) => p.name)).toContain('Velvet Falcon');

    expect((await patch(A, '/api/me', { title: 'Law Clerk', codeName: '' })).status).toBe(200);
    expect(((await get(B, `/api/chat/${chat}/messages`)).data.messages as Json[])[0].memberName).toBe('Ana Sample');
  });

  it('keeps the other profile details when only the title is sent', async () => {
    await patch(B, '/api/me', { title: 'Coordinator', codeName: 'Blue Comet', starSign: 'leo' });
    await patch(B, '/api/me', { title: 'Senior Coordinator' });
    expect((await get(B, '/api/me')).data.member).toMatchObject({ title: 'Senior Coordinator', codeName: 'Blue Comet', starSign: 'leo' });
    expect((await patch(B, '/api/me', { title: 'x', starSign: 'dragon' })).status).toBe(400);
  });
});

describe('Horoscopes', () => {
  it('gives each sign the same horoscope all day, and a new one the next day', () => {
    const a = horoscopeFor('leo', '2026-11-30');
    expect(horoscopeFor('leo', '2026-11-30')).toEqual(a);
    expect(a.luckyNumber).toBeGreaterThanOrEqual(1);
    expect(a.luckyNumber).toBeLessThanOrEqual(99);
    const texts = new Set(STAR_SIGNS.map(s => horoscopeFor(s.id, '2026-11-30').text));
    expect(texts.size).toBeGreaterThan(6);
    const week = new Set(['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'].map(d => horoscopeFor('leo', d).text));
    expect(week.size).toBeGreaterThan(1);
  });
});

describe('Removing people', () => {
  it('lets the Owner remove someone: access off, out of channels and the directory, history kept', async () => {
    const ch = (await post(A, '/api/chat/channels', { name: 'Removal test', memberIds: [ids[B]] })).data.id;
    await post(B, `/api/chat/${ch}/messages`, { body: 'Hello from Ben' });

    expect((await post(A, `/api/members/${ids[B]}/remove`)).status).toBe(403);
    expect((await post(OWNER, `/api/members/${ids[B]}/remove`)).status).toBe(200);
    expect((await get(B, '/api/me')).status).toBe(403);
    expect(((await get(A, '/api/staff')).data.staff as Json[]).some(s => s.id === ids[B])).toBe(false);
    const chats = (await get(A, '/api/chat')).data.chats as Json[];
    expect(chats.find(c => c.id === ch)!.members.some((p: Json) => p.id === ids[B])).toBe(false);
    expect(((await get(A, `/api/chat/${ch}/messages`)).data.messages as Json[]).some(m => m.body === 'Hello from Ben')).toBe(true);
    const people = (await get(OWNER, '/api/members')).data.members as Json[];
    expect(people.find(p => p.id === ids[B])).toMatchObject({ active: false });
    expect(people.find(p => p.id === ids[B])!.removedAt).toBeTruthy();

    expect((await post(OWNER, `/api/members/${ids[B]}/restore`)).status).toBe(200);
    expect((await get(B, '/api/me')).status).toBe(200);
  });

  it('lets administrators remove ordinary members only, and nobody remove themselves or the Owner', async () => {
    expect((await post(ADMIN, `/api/members/${ids[ADMIN2]}/remove`)).status).toBe(403);
    const owner = ((await get(OWNER, '/api/members')).data.members as Json[]).find(p => p.role === 'Owner')!;
    expect((await post(ADMIN, `/api/members/${owner.id}/remove`)).status).toBe(403);
    expect((await post(OWNER, `/api/members/${owner.id}/remove`)).status).toBe(400);
    expect((await post(ADMIN, `/api/members/${ids[ADMIN]}/remove`)).status).toBe(400);
    expect((await post(ADMIN, `/api/members/${ids[A]}/remove`)).status).toBe(200);
    expect((await post(ADMIN, `/api/members/${ids[A]}/restore`)).status).toBe(200);
  });
});
