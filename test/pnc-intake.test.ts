import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { env } from './env';

// Made-up people only.
const OWNER = 'owner@example.test';
const FIRM = 'ik-firm@example.test';
const MKT = 'ik-mkt@example.test';
type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
  const data = (res.headers.get('content-type') || '').includes('json') ? ((await res.json()) as Json) : ({} as Json);
  return { status: res.status, data };
}
const ids: Record<string, string> = {};

beforeAll(async () => {
  await call(OWNER, 'GET', '/api/me');
  for (const [email, name, divisions] of [[FIRM, 'Fay Intake', ['jdco']], [MKT, 'Max Marketing', ['marketing']]] as const) {
    const r = await call(OWNER, 'POST', '/api/members', { name, email, role: 'Member', divisions });
    expect(r.status).toBe(201);
    ids[email] = r.data.id;
  }
});

describe('How they contacted us', () => {
  it('records the method of first contact, including a description for Other', async () => {
    const owner = (await call(OWNER, 'GET', '/api/me')).data.member.id;
    expect((await call(OWNER, 'POST', '/api/pncs', { name: 'Bad Method', status: 'New', data: { intakeStaffId: owner, contactMethod: 'Carrier pigeon' } })).status).toBe(400);
    const id = (await call(OWNER, 'POST', '/api/pncs', { name: 'Lee Sample', status: 'New',
      data: { intakeStaffId: owner, firstContact: '2026-11-28', contactMethod: 'Other', contactMethodOther: 'Walk-in', lossDate: '2026-10-02' } })).data.id;
    expect((await call(OWNER, 'GET', `/api/pncs/${id}`)).data.pnc.data).toMatchObject({ firstContact: '2026-11-28', contactMethod: 'Other', contactMethodOther: 'Walk-in', lossDate: '2026-10-02' });
  });
});

describe('PNC intake call', () => {
  it('requires the person at the firm who took the intake call, and shows their name', async () => {
    expect((await call(OWNER, 'POST', '/api/pncs', { name: 'No Intake', status: 'New' })).status).toBe(400);
    // Must be someone with JD Law access.
    expect((await call(OWNER, 'POST', '/api/pncs', { name: 'Wrong Person', status: 'New', data: { intakeStaffId: ids[MKT] } })).status).toBe(400);
    const id = (await call(OWNER, 'POST', '/api/pncs', { name: 'Pat Sample', status: 'New', data: { intakeStaffId: ids[FIRM], jurisdiction: 'Ontario' } })).data.id;

    const one = (await call(OWNER, 'GET', `/api/pncs/${id}`)).data.pnc;
    expect(one).toMatchObject({ intakeName: 'Fay Intake', data: { intakeStaffId: ids[FIRM], jurisdiction: 'Ontario' } });
    const list = (await call(OWNER, 'GET', '/api/pncs?status=All')).data.pncs as Json[];
    expect(list.find(p => p.id === id)!.intakeName).toBe('Fay Intake');

    // If that person later loses access, the PNC can still be edited without changing who took the call.
    const fay = ((await call(OWNER, 'GET', '/api/members')).data.members as Json[]).find(m => m.id === ids[FIRM])!;
    expect((await call(OWNER, 'POST', `/api/members/${fay.id}/remove`)).status).toBe(200);
    const save = { name: 'Pat Sample', status: 'Contacting', data: { intakeStaffId: ids[FIRM], jurisdiction: 'Ontario' }, rev: one.rev };
    expect((await call(OWNER, 'PATCH', `/api/pncs/${id}`, save)).status).toBe(200);
    expect((await call(OWNER, 'PATCH', `/api/pncs/${id}`, { ...save, data: { intakeStaffId: null }, rev: one.rev + 1 })).status).toBe(400);
  });
});
