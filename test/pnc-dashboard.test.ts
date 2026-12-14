import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/worker/env';
import { app } from '../src/worker/index';
import { env } from './env';

// Made-up people only.
const OWNER = 'owner@example.test';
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

const me = async () => ((await call(OWNER, 'GET', '/api/me')).data.member.id) as string;
const dash = async (today: string) => (await call(OWNER, 'GET', `/api/pnc-dashboard?today=${today}`)).data;
const row = (d: Json, key: string) => (d.rows as Json[]).find(r => r.key === key)!;
/** Sets a PNC's status the way the workflows do, with the history entry dated as given. */
async function setStatus(id: string, status: string, at: string) {
  await env.DB.prepare('UPDATE pncs SET status = ? WHERE id = ?').bind(status, id).run();
  await env.DB.prepare('UPDATE pnc_status_history SET at = ? WHERE pnc_id = ? AND to_status = ?').bind(at, id, status).run();
}

describe('PNC dashboard', () => {
  it('counts PNCs and how they ended by day, week, month, year to date and full past years', async () => {
    const staff = await me();
    const add = async (name: string, firstContact: string, extra: Json = {}) => {
      const r = await call(OWNER, 'POST', '/api/pncs', { name, status: 'New', data: { intakeStaffId: staff, firstContact, ...extra } });
      expect(r.status, JSON.stringify(r.data)).toBe(201);
      return r.data.id as string;
    };
    const before = await dash('2026-12-16');
    // Wednesday Dec 16, 2026: the week runs from Monday Dec 14.
    await add('ZZTEST Today', '2026-12-16');
    await add('ZZTEST Monday', '2026-12-14');
    await add('ZZTEST Last week', '2026-12-11');
    await add('ZZTEST March', '2026-03-02');
    await add('ZZTEST Last year', '2025-06-30');
    const refused = await add('ZZTEST Refused', '2026-12-01');
    await setStatus(refused, 'Not retained', '2026-12-15T15:00:00.000Z');
    const referred = await add('ZZTEST Referred', '2025-11-01');
    await setStatus(referred, 'Referred', '2025-11-20T15:00:00.000Z');
    const retained = await add('ZZTEST Retained', '2026-12-10');
    // The retain workflow records the retainer date.
    await env.DB.prepare("UPDATE pncs SET data = json_set(data, '$.retainerDate', '2026-12-16') WHERE id = ?").bind(retained).run();
    await setStatus(retained, 'Retained', '2026-12-17T03:00:00.000Z');

    const d = await dash('2026-12-16');
    expect(d.weekStart).toBe('2026-12-14');
    const diff = (key: string, f: string) => row(d, key)[f] - row(before, key)[f];
    expect([diff('pncs', 'today'), diff('pncs', 'week'), diff('pncs', 'month'), diff('pncs', 'ytd')]).toEqual([1, 2, 5, 6]);
    expect(row(d, 'pncs').years['2025'] - (row(before, 'pncs').years?.['2025'] ?? 0)).toBe(2);
    expect([diff('cannotAssist', 'today'), diff('cannotAssist', 'week'), diff('cannotAssist', 'ytd')]).toEqual([0, 1, 1]);
    expect(row(d, 'referred').years['2025']).toBeGreaterThanOrEqual(1);
    expect(diff('referred', 'ytd')).toBe(0);
    // Retained counts on the retainer date, not the day the status changed.
    expect([diff('retained', 'today'), diff('retained', 'ytd')]).toEqual([1, 1]);

    // On January 1 the year to date starts again and 2026 becomes a full year.
    const jan = await dash('2027-01-01');
    expect(jan.pastYears.slice(0, 2)).toEqual(['2026', '2025']);
    expect(row(jan, 'pncs').ytd).toBe(0);
    expect(row(jan, 'pncs').years['2026']).toBe(row(d, 'pncs').ytd);
  });

  it('counts files settled, transferred out and closed without a monetary settlement from the File chart', async () => {
    const before = await dash('2026-12-16');
    const base = { clientMatter: 'ZZTEST, File', fileType: 'MVA' };
    expect((await call(OWNER, 'POST', '/api/file-chart', { ...base, section: 'closed' })).status).toBe(400);
    expect((await call(OWNER, 'POST', '/api/file-chart', { ...base, section: 'closed', outcome: 'Settled', outcomeDate: '2026-12-15' })).status).toBe(201);
    expect((await call(OWNER, 'POST', '/api/file-chart', { ...base, section: 'closed', outcome: 'Closed without monetary settlement', outcomeDate: '2026-12-02' })).status).toBe(201);
    const t = await call(OWNER, 'POST', '/api/file-chart', { ...base, section: 'transferred', outcomeDate: '2026-12-16' });
    expect(t.status).toBe(201);
    const d = await dash('2026-12-16');
    const diff = (key: string, f: string) => row(d, key)[f] - row(before, key)[f];
    expect([diff('settled', 'week'), diff('noSettlement', 'week'), diff('noSettlement', 'month'), diff('transferred', 'today')]).toEqual([1, 0, 1, 1]);

    // Moving a file back to Active takes it off the dashboard.
    const rows = (await call(OWNER, 'GET', '/api/file-chart?section=transferred')).data.rows as Json[];
    const tr = rows.find(r => r.id === t.data.id)!;
    expect(tr.outcome).toBe('Transferred out');
    expect((await call(OWNER, 'PATCH', `/api/file-chart/${tr.id}`, { ...base, section: 'active', rev: tr.rev })).status).toBe(200);
    expect(row(await dash('2026-12-16'), 'transferred').today).toBe(row(before, 'transferred').today);
  });

  it('is for JD Law staff only', async () => {
    const r = await call('nobody-pnc@example.test', 'GET', '/api/pnc-dashboard');
    expect([401, 403]).toContain(r.status);
  });
});
