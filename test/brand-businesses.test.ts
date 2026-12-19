import { describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { env } from './env';

// Made-up people and businesses only.
const OWNER = 'owner@example.test';
const STAFF = 'zz-brand-staff@example.test';
type Json = Record<string, any>;
async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, { method, headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  return { status: res.status, data: (await res.json().catch(() => ({}))) as Json };
}
const businesses = async () => (await call(OWNER, 'GET', '/api/library/businesses')).data.businesses as Json[];

describe('Letterhead & logos › Businesses', () => {
  it('starts with the old divisions, so existing files stay put', async () => {
    const names = (await businesses()).map(b => b.name);
    expect(names).toContain('JD Law');
    expect(names).toContain('Law Girl');
    expect((await businesses()).find(b => b.name === 'JD Law')!.id).toBe('jdco');
  });

  it('adds, renames and deletes a business; deleting keeps its files under Momentum / general', async () => {
    expect((await call(OWNER, 'POST', '/api/members', { name: 'ZZ Brand Staff', email: STAFF, role: 'Member', divisions: ['marketing'] })).status).toBe(201);
    const a = await call(STAFF, 'POST', '/api/library/businesses', { name: 'ZZTEST Bakery' });
    expect(a.status, JSON.stringify(a.data)).toBe(201);
    expect((await call(OWNER, 'POST', '/api/library/businesses', { name: 'zztest bakery' })).status).toBe(409);
    expect((await call(OWNER, 'POST', '/api/library/businesses', { name: '  ' })).status).toBe(400);

    const f = await call(STAFF, 'POST', '/api/library', { section: 'brand', title: 'ZZTEST Bakery logo', kind: 'Logo', division: a.data.id, link: 'https://example.test/logo' });
    expect(f.status, JSON.stringify(f.data)).toBe(201);
    expect((await call(STAFF, 'POST', '/api/library', { section: 'brand', title: 'ZZTEST Nowhere', kind: 'Logo', division: 'no-such-business', link: 'https://example.test/x' })).status).toBe(400);

    let b = (await businesses()).find(x => x.id === a.data.id)!;
    expect(b.files).toBe(1);
    expect((await call(STAFF, 'PATCH', `/api/library/businesses/${b.id}`, { name: 'ZZTEST Bake Shop', rev: b.rev })).status).toBe(200);
    b = (await businesses()).find(x => x.id === a.data.id)!;
    expect(b.name).toBe('ZZTEST Bake Shop');

    expect((await call(STAFF, 'DELETE', `/api/library/businesses/${b.id}`)).status).toBe(403);
    const del = await call(OWNER, 'DELETE', `/api/library/businesses/${b.id}`);
    expect(del.status, JSON.stringify(del.data)).toBe(200);
    expect(del.data.moved).toBe(1);
    expect((await businesses()).some(x => x.id === b.id)).toBe(false);
    const docs = (await call(OWNER, 'GET', '/api/library?section=brand')).data.docs as Json[];
    expect(docs.find(x => x.id === f.data.id)!.division).toBe('');
  });
});
