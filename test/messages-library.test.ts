import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { env } from './env';

// Made-up people only.
const OWNER = 'owner@example.test';
const ADMIN = 'dm-admin@example.test';
const A = 'dm-ana@example.test';
const B = 'dm-ben@example.test';
const C = 'dm-cal@example.test';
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
async function upload(user: string, path: string, bytes: Uint8Array, name: string) {
  const res = await app.request(path, {
    method: 'POST', body: bytes,
    headers: { 'x-dev-user': user, 'content-type': 'application/octet-stream', origin: 'http://localhost', 'x-file-name': encodeURIComponent(name) },
  }, env);
  return { status: res.status, data: (await res.json()) as Json };
}
const PDF = new TextEncoder().encode('%PDF-1.4\n% test\n');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const ids: Record<string, string> = {};
const unread = async (u: string) => (await get(u, '/api/chat/unread')).data.unread as number;

beforeAll(async () => {
  await get(OWNER, '/api/me');
  for (const [email, name, role] of [[ADMIN, 'Dee Admin', 'Administrator'], [A, 'Ana Example', 'Member'], [B, 'Ben Example', 'Member'], [C, 'Cal Example', 'Member']]) {
    const r = await post(OWNER, '/api/members', { name, email, role, divisions: [] });
    expect(r.status).toBe(201);
    ids[email] = r.data.id;
  }
});

describe('Direct messages', () => {
  it('keeps one conversation per set of people, readable only by them', async () => {
    const r = await post(A, '/api/chat/direct', { memberIds: [ids[B]] });
    expect(r.status).toBe(201);
    expect((await post(B, '/api/chat/direct', { memberIds: [ids[A]] })).data.id).toBe(r.data.id);
    expect((await post(A, `/api/chat/${r.data.id}/messages`, { body: 'Hi Ben, are you in today?' })).status).toBe(201);
    expect(await unread(B)).toBe(1);
    expect(await unread(A)).toBe(0);
    const latest = (await get(B, '/api/chat/unread')).data.latest;
    expect(latest).toMatchObject({ chatId: r.data.id, fromName: 'Ana Example', body: 'Hi Ben, are you in today?' });

    expect((await get(C, `/api/chat/${r.data.id}/messages`)).status).toBe(404);
    expect((await get(ADMIN, `/api/chat/${r.data.id}/messages`)).status).toBe(404);
    expect((await get(OWNER, `/api/chat/${r.data.id}/messages`)).status).toBe(404);
    expect((await post(C, `/api/chat/${r.data.id}/messages`, { body: 'Nope' })).status).toBe(404);

    const msgs = (await get(B, `/api/chat/${r.data.id}/messages`)).data;
    expect(msgs.messages).toHaveLength(1);
    expect((await post(B, `/api/chat/${r.data.id}/read`, { lastId: msgs.messages[0].id })).status).toBe(200);
    expect(await unread(B)).toBe(0);
    expect((await post(A, '/api/chat/direct', { memberIds: [] })).status).toBe(400);
  });

  it('lets people edit and remove only their own messages, keeping the earlier wording on record', async () => {
    const chat = (await post(A, '/api/chat/direct', { memberIds: [ids[B], ids[C]] })).data.id;
    const m = (await post(A, `/api/chat/${chat}/messages`, { body: 'Lunch at noon' })).data.id;
    const before = (await get(B, `/api/chat/${chat}/messages`)).data.ver;
    expect((await patch(B, `/api/chat/${chat}/messages/${m}`, { body: 'Hacked' })).status).toBe(403);
    expect((await patch(A, `/api/chat/${chat}/messages/${m}`, { body: 'Lunch at 12:30' })).status).toBe(200);
    const changed = (await get(B, `/api/chat/${chat}/messages?after=${before}`)).data.messages as Json[];
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ body: 'Lunch at 12:30' });
    expect(changed[0].editedAt).toBeTruthy();
    expect((await post(A, `/api/chat/${chat}/messages/${m}/remove`)).status).toBe(200);
    const gone = ((await get(C, `/api/chat/${chat}/messages`)).data.messages as Json[]).find(x => x.id === m)!;
    expect(gone.body).toBe('');
    expect(gone.deletedAt).toBeTruthy();
    const { results } = await env.DB.prepare('SELECT body, change FROM chat_message_history WHERE message_id = ? ORDER BY rowid').bind(m).all<Json>();
    expect(results.map(r => [r.change, r.body])).toEqual([['edited', 'Lunch at noon'], ['removed', 'Lunch at 12:30']]);
    expect(await unread(B)).toBe(0); // removed messages don't count
  });

  it('runs open and private channels', async () => {
    const open = await post(A, '/api/chat/channels', { name: 'Office news', about: 'Anything office', memberIds: [ids[B]] });
    expect(open.status).toBe(201);
    expect((await post(B, '/api/chat/channels', { name: 'office NEWS' })).status).toBe(409);
    const priv = (await post(A, '/api/chat/channels', { name: 'Planning', private: true })).data.id;

    const cList = (await get(C, '/api/chat')).data;
    expect((cList.openChannels as Json[]).map(x => x.name)).toContain('Office news');
    expect((cList.openChannels as Json[]).map(x => x.name)).not.toContain('Planning');
    expect((await get(C, `/api/chat/${priv}/messages`)).status).toBe(404);
    expect((await post(C, `/api/chat/channels/${priv}/join`)).status).toBe(404);

    await post(A, `/api/chat/${open.data.id}/messages`, { body: 'Welcome' });
    expect((await post(C, `/api/chat/${open.data.id}/messages`, { body: 'Hi' })).status).toBe(403); // must join first
    expect((await post(C, `/api/chat/channels/${open.data.id}/join`)).status).toBe(200);
    expect(await unread(C)).toBe(0); // joining doesn't make old messages unread
    expect((await post(C, `/api/chat/${open.data.id}/messages`, { body: 'Hi' })).status).toBe(201);

    expect((await post(B, `/api/chat/channels/${open.data.id}/members/${ids[C]}/remove`)).status).toBe(403);
    expect((await post(C, `/api/chat/channels/${open.data.id}/members/${ids[C]}/remove`)).status).toBe(200); // leaving
    expect((await post(A, `/api/chat/channels/${priv}/members`, { memberIds: [ids[C]] })).status).toBe(200);
    expect((await get(C, `/api/chat/${priv}/messages`)).status).toBe(200);

    const ch = ((await get(A, '/api/chat')).data.chats as Json[]).find(x => x.id === open.data.id)!;
    expect((await patch(B, `/api/chat/channels/${open.data.id}`, { name: 'Office news', archived: true, rev: ch.rev })).status).toBe(403);
    expect((await patch(ADMIN, `/api/chat/channels/${open.data.id}`, { name: 'Office news', archived: true, rev: ch.rev })).status).toBe(404); // not in it
    expect((await patch(A, `/api/chat/channels/${open.data.id}`, { name: 'Office news', archived: true, rev: ch.rev })).status).toBe(200);
    expect((await post(B, `/api/chat/${open.data.id}/messages`, { body: 'Too late' })).status).toBe(400);
  });

  it('posts files as messages for the people in the conversation only', async () => {
    const chat = (await post(A, '/api/chat/direct', { memberIds: [ids[B]] })).data.id;
    const up = await upload(A, `/api/chat/${chat}/files`, PDF, 'Agenda.pdf');
    expect(up.status).toBe(201);
    expect((await upload(A, `/api/chat/${chat}/files`, new TextEncoder().encode('<script>alert(1)</script>'), 'x.html')).status).toBe(415);
    expect((await upload(C, `/api/chat/${chat}/files`, PDF, 'x.pdf')).status).toBe(404);
    const msg = ((await get(B, `/api/chat/${chat}/messages`)).data.messages as Json[]).find(x => x.id === up.data.id)!;
    expect(msg.files[0]).toMatchObject({ fileName: 'Agenda.pdf', contentType: 'application/pdf' });
    const ok = await app.request(`/api/chat/${chat}/files/${msg.files[0].id}`, { headers: { 'x-dev-user': B } }, env);
    expect(ok.status).toBe(200);
    expect((await app.request(`/api/chat/${chat}/files/${msg.files[0].id}`, { headers: { 'x-dev-user': C } }, env)).status).toBe(404);
  });
});

describe('Team documents, letterhead and logos, staff directory', () => {
  it('lets administrators manage documents and everyone open them', async () => {
    expect((await post(A, '/api/library', { section: 'handbook', title: 'Handbook' })).status).toBe(403);
    const r = await post(ADMIN, '/api/library', { section: 'handbook', title: 'Employee handbook 2026', description: 'Start here' });
    expect(r.status).toBe(201);
    expect((await upload(A, `/api/library/${r.data.id}/file`, PDF, 'Handbook.pdf')).status).toBe(403);
    expect((await upload(ADMIN, `/api/library/${r.data.id}/file`, PDF, 'Handbook.pdf')).status).toBe(201);
    const file = await app.request(`/api/library/${r.data.id}/file?download=1`, { headers: { 'x-dev-user': C } }, env);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-disposition')).toMatch(/^attachment/);

    const logo = (await post(OWNER, '/api/library', { section: 'brand', title: 'JD Law logo', kind: 'Logo', division: 'jdco' })).data.id;
    expect((await upload(OWNER, `/api/library/${logo}/file`, PNG, 'jdco-logo.png')).status).toBe(201);
    expect((await post(OWNER, '/api/library', { section: 'brand', title: 'Bad', division: 'nope' })).status).toBe(400);
    expect((await post(OWNER, '/api/library', { section: 'policies', title: 'Link only', link: 'http://example.test' })).status).toBe(400);

    const docs = (await get(C, '/api/library?section=brand')).data.docs as Json[];
    expect(docs.find(d => d.id === logo)).toMatchObject({ kind: 'Logo', division: 'jdco', fileName: 'jdco-logo.png', contentType: 'image/png' });
    const doc = ((await get(C, '/api/library')).data.docs as Json[]).find(d => d.id === r.data.id)!;
    expect(doc).toMatchObject({ kind: '', division: '' });
    expect(doc.data).toBeUndefined();

    // Anyone can add, change and upload letterhead and logos, but not move them into team documents or remove them.
    const staffLogo = await post(A, '/api/library', { section: 'brand', title: 'ZZTEST letterhead', kind: 'Letterhead', division: 'jdco' });
    expect(staffLogo.status).toBe(201);
    expect((await upload(A, `/api/library/${staffLogo.data.id}/file`, PDF, 'letterhead.pdf')).status).toBe(201);
    expect((await upload(A, `/api/library/${r.data.id}/file`, PDF, 'Handbook.pdf')).status).toBe(403);
    const mine = ((await get(A, '/api/library?section=brand')).data.docs as Json[]).find(d => d.id === staffLogo.data.id)!;
    expect((await patch(A, `/api/library/${mine.id}`, { section: 'brand', title: 'ZZTEST letterhead (Word)', kind: 'Letterhead', division: 'jdco', rev: mine.rev })).status).toBe(200);
    expect((await patch(A, `/api/library/${mine.id}`, { section: 'policies', title: 'Moved', rev: (mine.rev as number) + 1 })).status).toBe(403);
    expect((await post(A, `/api/library/${staffLogo.data.id}/remove`)).status).toBe(403);

    expect((await post(A, `/api/library/${logo}/remove`)).status).toBe(403);
    expect((await post(ADMIN, `/api/library/${logo}/remove`)).status).toBe(200);
  });

  it('shows everyone the staff directory, with details people add themselves', async () => {
    expect((await patch(A, '/api/me', { title: 'Law Clerk', phone: '416-555-0100', mobile: '', about: 'Intake and PNCs' })).status).toBe(200);
    expect((await patch(A, '/api/me', { title: 'Senior Law Clerk' })).status).toBe(200); // other details kept
    const staff = (await get(C, '/api/staff')).data.staff as Json[];
    expect(staff.find(s => s.name === 'Ana Example')).toMatchObject({ title: 'Senior Law Clerk', phone: '416-555-0100', about: 'Intake and PNCs', email: A });
  });
});
