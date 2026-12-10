import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/worker/env';
import { app } from '../src/worker/index';
import { RECORD_KINDS } from '../src/worker/routes/records';
import { env } from './env';

// Made-up people and records only.
const OWNER = 'owner@example.test';
const ADMIN = 'records-admin@example.test';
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
const count = async (sql: string, ...args: unknown[]) => Number((await env.DB.prepare(sql).bind(...(args as never[])).first<{ n: number }>())?.n);

beforeAll(async () => {
  await call(OWNER, 'GET', '/api/me');
  const all = ['office', 'jdco', 'marketing', 'lawgirl', 'plstack', 'cbpla', 'publishing', 'kitchen', 'accounting', 'properties', 'personal'];
  expect((await call(OWNER, 'POST', '/api/members', { name: 'Records Admin', email: ADMIN, role: 'Administrator', divisions: all })).status).toBe(201);
});

describe('Permanent delete', () => {
  it('knows every record type: each one answers "not found" for a missing record', async () => {
    for (const type of Object.keys(RECORD_KINDS)) {
      const r = await call(OWNER, 'GET', `/api/records/${type}/zztest-missing/preview`);
      expect(r.status, `${type}: ${JSON.stringify(r.data)}`).toBe(404);
    }
    expect((await call(OWNER, 'GET', '/api/records/members/x/preview')).status).toBe(404);
  });

  it('is for Jasmine only, administrators included', async () => {
    const c = await call(OWNER, 'POST', '/api/contacts', { division: 'office', name: 'ZZTEST Delete Me' });
    expect((await call(ADMIN, 'GET', `/api/records/contact/${c.data.id}/preview`)).status).toBe(403);
    expect((await call(ADMIN, 'DELETE', `/api/records/contact/${c.data.id}`)).status).toBe(403);
    expect((await call(OWNER, 'DELETE', `/api/records/contact/${c.data.id}`)).status).toBe(200);
    expect(await count('SELECT COUNT(*) AS n FROM div_contacts WHERE id = ?', c.data.id)).toBe(0);
  });

  it('deletes a client with their files, unlinks related records, and logs it', async () => {
    const cl = await call(OWNER, 'POST', '/api/clients', { lastName: 'Zztestdelete', firstName: 'Pat', email: 'zztestdelete@example.test' });
    const mt = await call(OWNER, 'POST', '/api/matters', { clientId: cl.data.id, fileNumber: 'ZZ9001', caseType: 'Personal injury', lawyerId: 'counsel-jasmine-daya', status: 'Open' });
    expect(mt.status).toBe(201);
    const ex = await call(OWNER, 'POST', '/api/expenses', { scope: 'client', matterId: mt.data.id, date: '2026-01-05', provider: 'ZZTEST Courier', description: 'ZZTEST delivery', currency: 'CAD', amountCents: 1500, payStatus: 'Unpaid' });
    expect(ex.status, JSON.stringify(ex.data)).toBe(201);

    const pre = await call(OWNER, 'GET', `/api/records/client/${cl.data.id}/preview`);
    expect(pre.status).toBe(200);
    expect(pre.data.label).toBe('Zztestdelete, Pat');
    expect(pre.data.alsoDeleted).toEqual(expect.arrayContaining([{ what: 'files (matters)', count: 1 }]));
    expect(pre.data.alsoDeleted).toEqual(expect.arrayContaining([{ what: 'expenses', count: 1 }]));

    expect((await call(OWNER, 'DELETE', `/api/records/client/${cl.data.id}`)).status).toBe(200);
    expect(await count('SELECT COUNT(*) AS n FROM clients WHERE id = ?', cl.data.id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM matters WHERE id = ?', mt.data.id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM expenses WHERE id = ?', ex.data.id)).toBe(0);
    expect(JSON.stringify((await call(OWNER, 'GET', '/api/audit?limit=50')).data)).toMatch(/Deleted client.*Zztestdelete, Pat|Zztestdelete, Pat.*Deleted client/);
    expect((await call(OWNER, 'DELETE', `/api/records/client/${cl.data.id}`)).status).toBe(404);
  });

  it('refuses records a locked activity log points at, and deletes feedback with its replies', async () => {
    // Every edition and book has studio activity, and that log is locked.
    const active = await env.DB.prepare('SELECT a.edition_id AS id, v.book_id AS book FROM pub_activity a JOIN pub_editions e ON e.id = a.edition_id JOIN pub_versions v ON v.id = e.version_id LIMIT 1').first<{ id: string; book: string }>();
    for (const [type, id] of [['edition', active!.id], ['book', active!.book]]) {
      const r = await call(OWNER, 'GET', `/api/records/${type}/${id}/preview`);
      expect(r.status, type).toBe(409);
      expect(r.data.error).toMatch(/locked activity log \(Publishing Studio activity\)/);
      expect((await call(OWNER, 'DELETE', `/api/records/${type}/${id}`)).status, type).toBe(409);
    }
    expect(await count('SELECT COUNT(*) AS n FROM pub_editions WHERE id = ?', active!.id)).toBe(1);

    // A feedback message goes with its replies.
    const fb = await call(OWNER, 'POST', `/api/studio/editions/${active!.id}/feedback`, { body: 'ZZTEST note', kind: 'comment' });
    expect(fb.status).toBe(201);
    expect((await call(OWNER, 'POST', `/api/studio/editions/${active!.id}/feedback`, { body: 'ZZTEST reply', parentId: fb.data.id })).status).toBe(201);
    expect((await call(OWNER, 'GET', `/api/records/pub-feedback/${fb.data.id}/preview`)).data.alsoDeleted).toEqual([{ what: 'feedback messages', count: 1 }]);
    expect((await call(OWNER, 'DELETE', `/api/records/pub-feedback/${fb.data.id}`)).status).toBe(200);
    expect(await count("SELECT COUNT(*) AS n FROM pub_feedback WHERE body LIKE 'ZZTEST%'")).toBe(0);
  });

  it('deletes a corporation with its tax filings and history', async () => {
    const co = await call(OWNER, 'POST', '/api/accounting/corporations', { name: 'ZZTEST Delete Corp', country: 'CA', jurisdiction: 'ON', fiscalYearEnd: '12-31' });
    expect(co.status).toBe(201);
    expect((await call(OWNER, 'POST', '/api/accounting/tax-filings', { corporationId: co.data.id, yearEnd: '2025-12-31', form: 'T2' })).status).toBe(201);
    const pre = await call(OWNER, 'GET', `/api/records/corporation/${co.data.id}/preview`);
    expect(pre.data.alsoDeleted).toEqual(expect.arrayContaining([{ what: 'tax filings', count: 1 }]));
    expect((await call(ADMIN, 'POST', `/api/accounting/corporations/${co.data.id}/delete`)).status).toBe(403);
    expect((await call(OWNER, 'DELETE', `/api/records/corporation/${co.data.id}`)).status).toBe(200);
    expect(await count('SELECT COUNT(*) AS n FROM tax_filings WHERE corporation_id = ?', co.data.id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM corporation_history WHERE corporation_id = ?', co.data.id)).toBe(0);
  });

  it('leaves faxes to the Fax Centre, and fax contacts to Jasmine', async () => {
    expect((await call(OWNER, 'GET', '/api/records/fax/x/preview')).status).toBe(404);
    const fc = await call(OWNER, 'POST', '/api/fax/contacts', { organization: 'ZZTEST Fax Org', fax: '416-555-0199' });
    expect(fc.status, JSON.stringify(fc.data)).toBe(201);
    expect((await call(ADMIN, 'POST', `/api/fax/contacts/${fc.data.id}/delete`)).status).toBe(403);
    expect((await call(OWNER, 'POST', `/api/fax/contacts/${fc.data.id}/delete`)).status).toBe(200);
  });
});
