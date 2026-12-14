import { describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { env } from './env';

// Made-up people only.
const OWNER = 'owner@example.test';
const OTHER = 'zz-kids-other@example.test';
type Json = Record<string, any>;
async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, { method, headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  return { status: res.status, data: (await res.json().catch(() => ({}))) as Json };
}
const listOf = async (q: string) => ((await call(OWNER, 'GET', `/api/contacts?${q}`)).data.contacts as Json[]);

describe('JD (EA Access) › Contacts – Kiddies', () => {
  it('keeps Kiddies contacts apart and records which children each is for', async () => {
    expect((await call(OWNER, 'POST', '/api/contacts', { division: 'ea', list: 'kids', name: 'ZZTEST Paediatrician', children: [] })).status).toBe(400);
    expect((await call(OWNER, 'POST', '/api/contacts', { division: 'ea', list: 'kids', name: 'ZZTEST Nobody', children: ['Someone'] })).status).toBe(400);
    expect((await call(OWNER, 'POST', '/api/contacts', { division: 'jdco', list: 'kids', name: 'ZZTEST Wrong', children: ['Bella'] })).status).toBe(400);
    const k = await call(OWNER, 'POST', '/api/contacts', { division: 'ea', list: 'kids', name: 'ZZTEST Paediatrician', email: 'doc@example.test', children: ['Vince', 'Gabriel', 'Vince'] });
    expect(k.status, JSON.stringify(k.data)).toBe(201);
    const main = await call(OWNER, 'POST', '/api/contacts', { division: 'ea', name: 'ZZTEST Main', email: 'doc@example.test' });
    expect(main.status).toBe(201); // same email in the other EA list isn't a duplicate

    const kids = await listOf('division=ea&list=kids');
    const doc = kids.find(c => c.id === k.data.id)!;
    expect(doc.children).toEqual(['Gabriel', 'Vince']);
    expect(kids.some(c => c.id === main.data.id)).toBe(false);
    expect((await listOf('division=ea')).some(c => c.id === k.data.id)).toBe(false);

    const r = await call(OWNER, 'PATCH', `/api/contacts/${k.data.id}`, { division: 'ea', list: 'kids', name: 'ZZTEST Paediatrician', children: ['Anthony Jr.', 'Bella'], rev: doc.rev });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect((await listOf('division=ea&list=kids')).find(c => c.id === k.data.id)!.children).toEqual(['Anthony Jr.', 'Bella']);
    expect((await call(OWNER, 'PATCH', `/api/contacts/${k.data.id}`, { division: 'ea', name: 'ZZTEST Paediatrician', rev: doc.rev + 1 })).status).toBe(400);
  });

  it('Contacts – JD Personal keeps a service, address and city', async () => {
    const a = await call(OWNER, 'POST', '/api/contacts', { division: 'ea', name: 'ZZTEST Dry Cleaner', role: 'Dry cleaning', address: '1 Example St, Unit 2', city: 'Testville' });
    expect(a.status, JSON.stringify(a.data)).toBe(201);
    const c = (await listOf('division=ea')).find(x => x.id === a.data.id)!;
    expect([c.role, c.address, c.city]).toEqual(['Dry cleaning', '1 Example St, Unit 2', 'Testville']);
    const r = await call(OWNER, 'PATCH', `/api/contacts/${a.data.id}`, { division: 'ea', name: 'ZZTEST Dry Cleaner', role: 'Dry cleaning', address: '9 Other Rd', city: 'Elsewhere', rev: c.rev });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const d = (await listOf('division=ea')).find(x => x.id === a.data.id)!;
    expect([d.address, d.city]).toEqual(['9 Other Rd', 'Elsewhere']);
  });

  it('needs JD (EA Access)', async () => {
    expect((await call(OWNER, 'POST', '/api/members', { name: 'ZZ Other', email: OTHER, role: 'Member', divisions: ['marketing'] })).status).toBe(201);
    expect((await call(OTHER, 'GET', '/api/contacts?division=ea&list=kids')).status).toBe(403);
  });
});
