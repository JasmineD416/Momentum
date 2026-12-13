import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/worker/env';
import { app } from '../src/worker/index';
import { env } from './env';

// Made-up people only.
const OWNER = 'owner@example.test';
const ADMIN = 'ea-admin@example.test';
const STAFF = 'ea-staff@example.test';
type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown, e: Env = env) {
  const res = await app.request(path, {
    method,
    headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, e);
  const data = (res.headers.get('content-type') || '').includes('json') ? ((await res.json()) as Json) : ({} as Json);
  return { status: res.status, data };
}

beforeAll(async () => {
  await call(OWNER, 'GET', '/api/me');
  expect((await call(OWNER, 'POST', '/api/members', { name: 'EA Admin', email: ADMIN, role: 'Administrator', divisions: ['office'] })).status).toBe(201);
  expect((await call(OWNER, 'POST', '/api/members', { name: 'EA Staff', email: STAFF, role: 'Member', divisions: [] })).status).toBe(201);
});
describe('JD (EA Access)', () => {
  it('numbers its contacts 1, 2, 3 in the order they are added and keeps them to people with the division', async () => {
    const names = ['ZZTEST EA Zed', 'ZZTEST EA Amy', 'ZZTEST EA Bob'];
    for (const name of names) expect((await call(OWNER, 'POST', '/api/contacts', { division: 'ea', name, ownerId: null })).status).toBe(201);
    const list = (await call(OWNER, 'GET', '/api/contacts?division=ea')).data.contacts as Json[];
    const no = (n: string) => list.find(x => x.name === n)!.number as number;
    expect(names.map(no)).toEqual([no(names[0]), no(names[0]) + 1, no(names[0]) + 2]);

    // Editing keeps the number; each division counts on its own.
    const zed = list.find(x => x.name === names[0])!;
    expect((await call(OWNER, 'PATCH', `/api/contacts/${zed.id}`, { division: 'ea', name: 'ZZTEST EA Zed Two', ownerId: null, rev: zed.rev })).status).toBe(200);
    expect(((await call(OWNER, 'GET', '/api/contacts?division=ea')).data.contacts as Json[]).find(x => x.id === zed.id)!.number).toBe(zed.number);
    expect((await call(OWNER, 'POST', '/api/contacts', { division: 'kitchen', name: 'ZZTEST Kitchen', ownerId: null })).status).toBe(201);
    expect(((await call(OWNER, 'GET', '/api/contacts?division=ea')).data.contacts as Json[]).length).toBe(3);

    for (const who of [ADMIN, STAFF]) {
      expect((await call(who, 'GET', '/api/contacts?division=ea')).status, who).toBe(403);
      expect((await call(who, 'POST', '/api/contacts', { division: 'ea', name: 'ZZTEST Nope' })).status, who).toBe(403);
      expect((await call(who, 'GET', '/api/summary')).data.contacts?.ea, who).toBeUndefined();
      expect(JSON.stringify((await call(who, 'GET', '/api/audit?limit=200')).data), who).not.toMatch(/ZZTEST EA/);
    }
    expect(JSON.stringify((await call(OWNER, 'GET', '/api/audit?limit=200')).data)).toMatch(/ZZTEST EA Amy/);
  });

  it('can only be granted by Jasmine', async () => {
    expect((await call(ADMIN, 'POST', '/api/members', { name: 'Try', email: 'try-ea@example.test', role: 'Member', divisions: ['ea'] })).status).toBe(403);
  });
});
