import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/worker/env';
import { app } from '../src/worker/index';
import { env } from './env';

// Made-up people only.
const OWNER = 'owner@example.test';
const ADMIN = 'personal-admin@example.test';
const STAFF = 'personal-staff@example.test';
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
  expect((await call(OWNER, 'POST', '/api/members', { name: 'Personal Admin', email: ADMIN, role: 'Administrator', divisions: ['office'] })).status).toBe(201);
  expect((await call(OWNER, 'POST', '/api/members', { name: 'Personal Staff', email: STAFF, role: 'Member', divisions: [] })).status).toBe(201);
});

describe('JD Personal', () => {
  it('keeps the contact directory, its counts and its activity to people with the division', async () => {
    const add = await call(OWNER, 'POST', '/api/contacts', { division: 'personal', name: 'ZZTEST Personal Contact', email: 'zztest-personal@example.test', ownerId: null });
    expect(add.status).toBe(201);
    expect((await call(OWNER, 'GET', '/api/contacts?division=personal')).data.contacts.map((x: Json) => x.name)).toContain('ZZTEST Personal Contact');

    for (const who of [ADMIN, STAFF]) {
      expect((await call(who, 'GET', '/api/contacts?division=personal')).status, who).toBe(403);
      expect((await call(who, 'POST', '/api/contacts', { division: 'personal', name: 'ZZTEST Nope' })).status, who).toBe(403);
      expect((await call(who, 'GET', '/api/summary')).data.contacts.personal, who).toBeUndefined();
      expect(JSON.stringify((await call(who, 'GET', '/api/audit?limit=200')).data), who).not.toMatch(/ZZTEST Personal Contact/);
    }
    expect(JSON.stringify((await call(OWNER, 'GET', '/api/audit?limit=200')).data)).toMatch(/ZZTEST Personal Contact/);
  });

  it('can only be granted by Jasmine', async () => {
    expect((await call(ADMIN, 'POST', '/api/members', { name: 'Try', email: 'try-personal@example.test', role: 'Member', divisions: ['personal'] })).status).toBe(403);
  });
});
