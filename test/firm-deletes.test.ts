import { env } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';

// Deleting clients, PNCs and file chart rows. Made-up data only.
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
const del = (u: string, p: string) => call(u, 'DELETE', p, {});
const ownerId = async () => (await get(OWNER, '/api/me')).data.member.id as string;
let seq = 0;
async function addMember(role: 'Member' | 'Administrator') {
  const email = `fd-${role.toLowerCase()}-${++seq}@example.test`;
  expect((await post(OWNER, '/api/members', { name: `${role} ${seq}`, email, role, divisions: ['jdco'] })).status).toBe(201);
  return email;
}
async function clientWithFile(fileNumber: string) {
  const cl = await post(OWNER, '/api/clients', { lastName: `Sample${fileNumber}`, firstName: 'Pat' });
  const mt = await post(OWNER, '/api/matters', { clientId: cl.data.id, fileNumber, caseType: 'Personal injury', lawyerId: 'counsel-jasmine-daya', status: 'Open' });
  expect(mt.status).toBe(201);
  return { clientId: cl.data.id as string, matterId: mt.data.id as string };
}

beforeEach(async () => { await get(OWNER, '/api/me'); });

describe('deleting firm records', () => {
  it('lets only Jasmine delete a client with their files, but not one whose files have expenses', async () => {
    const member = await addMember('Member');
    const admin = await addMember('Administrator');
    const { clientId, matterId } = await clientWithFile('FD100');
    expect((await post(OWNER, `/api/matters/${matterId}/checklist/start`)).status).toBeLessThan(300);
    // A PNC converted to this client stays, unlinked.
    const pnc = (await post(OWNER, '/api/pncs', { name: 'Sample Person', status: 'New', data: { intakeStaffId: await ownerId() } })).data.id as string;
    expect((await post(OWNER, `/api/pncs/${pnc}/convert`, { retainerSigned: true, retainerDate: '2026-01-05', lawyerId: 'counsel-jasmine-daya', fileNumber: 'FD101', caseType: 'Other', linkClientId: clientId, rev: 1 })).status).toBe(201);

    expect((await del(member, `/api/clients/${clientId}`)).status).toBe(403);
    expect((await del(admin, `/api/clients/${clientId}`)).status).toBe(403);
    expect((await del(OWNER, `/api/clients/${clientId}`)).status).toBe(200);
    expect((await get(OWNER, `/api/clients/${clientId}`)).status).toBe(404);
    expect((await get(OWNER, `/api/matters/${matterId}`)).status).toBe(404);
    const p = (await get(OWNER, `/api/pncs/${pnc}`)).data.pnc;
    expect(p).toMatchObject({ convertedClientId: null, convertedMatterId: null });
    expect((await del(OWNER, `/api/clients/${clientId}`)).status).toBe(404);

    const kept = await clientWithFile('FD200');
    expect((await post(OWNER, '/api/expenses', { scope: 'client', matterId: kept.matterId, date: '2026-10-01', provider: 'Court', currency: 'CAD', amountCents: 5000, payStatus: 'Unpaid' })).status).toBe(201);
    const r = await del(OWNER, `/api/clients/${kept.clientId}`);
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(/1 expense/);
    expect((await get(OWNER, `/api/clients/${kept.clientId}`)).status).toBe(200);
  });

  it('lets Jasmine delete a PNC with its attempts', async () => {
    const member = await addMember('Member');
    const id = (await post(OWNER, '/api/pncs', { name: 'Sample Caller', status: 'New', followUp: '2031-01-01', data: { intakeStaffId: await ownerId() } })).data.id as string;
    expect((await post(OWNER, `/api/pncs/${id}/attempts`, { at: new Date().toISOString(), method: 'Call', outcome: 'Reached' })).status).toBe(201);
    expect((await del(member, `/api/pncs/${id}`)).status).toBe(403);
    expect((await del(OWNER, `/api/pncs/${id}`)).status).toBe(200);
    expect((await get(OWNER, `/api/pncs/${id}`)).status).toBe(404);
    expect((await get(OWNER, '/api/pncs?status=All')).data.pncs.some((x: Json) => x.id === id)).toBe(false);
  });

  it('lets Jasmine delete a file chart row', async () => {
    const member = await addMember('Member');
    const id = (await post(OWNER, '/api/file-chart', { section: 'active', clientMatter: 'Sample v. Example', currency: 'CAD', verification: 'Review' })).data.id as string;
    expect(id).toBeTruthy();
    expect((await post(member, `/api/file-chart/${id}/delete`)).status).toBe(403);
    expect((await post(OWNER, `/api/file-chart/${id}/delete`)).status).toBe(200);
    expect((await get(OWNER, '/api/file-chart?section=all')).data.rows.some((x: Json) => x.id === id)).toBe(false);
  });
});
