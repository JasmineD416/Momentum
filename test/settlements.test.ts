import { describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { env } from './env';

// Made-up people and files only.
const OWNER = 'owner@example.test';
const LAWYER = 'zz-settle-firm@example.test';
type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? ((await res.json()) as Json) : ({ text: await res.text() } as Json);
  return { status: res.status, data };
}
const sheet = async (kind: string, year = '2026') => (await call(OWNER, 'GET', `/api/accounting/settlements?kind=${kind}&year=${year}`)).data;
const find = (s: Json, name: string) => (s.rows as Json[]).find(r => r.clientMatter === name);

describe('JD Law settlements', () => {
  it('adds settled files on their own, works out the net to the client and records several payors', async () => {
    const f = await call(OWNER, 'POST', '/api/file-chart', { section: 'closed', clientMatter: 'ZZTEST, Settle One', fileNumber: 'ZZ-1', fileType: 'MVA', outcome: 'Settled', outcomeDate: '2026-11-03' });
    expect(f.status, JSON.stringify(f.data)).toBe(201);
    // Not settled, or settled before 2026: not on the sheet.
    await call(OWNER, 'POST', '/api/file-chart', { section: 'closed', clientMatter: 'ZZTEST, Dismissed', fileType: 'MVA', outcome: 'Closed without monetary settlement', outcomeDate: '2026-11-04' });
    await call(OWNER, 'POST', '/api/file-chart', { section: 'closed', clientMatter: 'ZZTEST, Old', fileType: 'MVA', outcome: 'Settled', outcomeDate: '2025-05-01' });

    let s = await sheet('settlement');
    expect(s.years).toContain('2026');
    const r = find(s, 'ZZTEST, Settle One')!;
    expect(r).toBeTruthy();
    expect(r.number).toBeGreaterThan(0);
    expect([r.settledOn, r.fileNumber, r.netToClientCents]).toEqual(['2026-11-03', 'ZZ-1', null]);
    expect(find(s, 'ZZTEST, Dismissed')).toBeUndefined();
    expect(find(s, 'ZZTEST, Old')).toBeUndefined();

    const save = (extra: Json) => call(OWNER, 'PATCH', `/api/accounting/settlements/${r.id}`, {
      rev: r.rev, grossCents: 10_000_000, feesCents: 3_000_000, disbursementsCents: 250_000, hstCents: 422_500, ohipCents: 120_000,
      expenses: [{ label: 'Medical records', amountCents: 35_000 }, { label: 'Expert report', amountCents: 150_000 }],
      payments: [
        { payor: 'ZZTEST Insurer', amountCents: 6_000_000, method: 'Cheque', receivedOn: '2026-11-20', reference: '1001' },
        { payor: 'ZZTEST Insurer', amountCents: 2_000_000, method: 'Cheque', receivedOn: '2026-11-20', reference: '1002' },
        { payor: 'ZZTEST Second Party', amountCents: 1_500_000, method: 'EFT/Wire', receivedOn: '2026-11-25' },
      ], ...extra,
    });
    expect((await save({ payments: [{ payor: 'X', amountCents: 100, method: 'Bitcoin' }] })).status).toBe(400);
    const ok = await save({});
    expect(ok.status, JSON.stringify(ok.data)).toBe(200);
    expect((await save({})).status).toBe(409); // stale rev

    s = await sheet('settlement');
    const after = find(s, 'ZZTEST, Settle One')!;
    // 100,000 − 30,000 − 2,500 − 4,225 − 1,200 − 350 − 1,500 = 60,225
    expect(after.netToClientCents).toBe(6_022_500);
    expect(after.otherCents).toBe(185_000);
    expect(after.receivedCents).toBe(9_500_000);
    expect(after.outstandingCents).toBe(500_000);
    expect(after.payments.map((p: Json) => p.method)).toEqual(['Cheque', 'Cheque', 'EFT/Wire']);

    const csv = await call(OWNER, 'GET', '/api/accounting/settlements/export?kind=settlement&year=2026');
    expect(csv.status).toBe(200);
    expect(csv.data.text).toContain('Net to client');
    expect(csv.data.text).toContain('60225.00');

    // With amounts entered, the file can't be removed from the File chart while its settlement record has money in it.
    expect((await call(OWNER, 'POST', `/api/file-chart/${f.data.id}/delete`)).status).toBe(409);
    // Moving the file off Settled keeps the filled-in record, flagged.
    const fc = await env.DB.prepare('SELECT rev FROM file_chart WHERE id = ?').bind(f.data.id).first<{ rev: number }>();
    expect((await call(OWNER, 'PATCH', `/api/file-chart/${f.data.id}`, { section: 'active', clientMatter: 'ZZTEST, Settle One', fileNumber: 'ZZ-1', fileType: 'MVA', rev: fc!.rev })).status).toBe(200);
    s = await sheet('settlement');
    expect(find(s, 'ZZTEST, Settle One')!.sourceOk).toBe(false);
  });

  it('drops an empty record when the file is no longer settled', async () => {
    const f = await call(OWNER, 'POST', '/api/file-chart', { section: 'closed', clientMatter: 'ZZTEST, Changed mind', fileType: 'MVA', outcome: 'Settled', outcomeDate: '2026-10-01' });
    expect(find(await sheet('settlement'), 'ZZTEST, Changed mind')).toBeTruthy();
    const fc = await env.DB.prepare('SELECT rev FROM file_chart WHERE id = ?').bind(f.data.id).first<{ rev: number }>();
    await call(OWNER, 'PATCH', `/api/file-chart/${f.data.id}`, { section: 'closed', clientMatter: 'ZZTEST, Changed mind', fileType: 'MVA', outcome: 'Closed without monetary settlement', outcomeDate: '2026-10-01', rev: fc!.rev });
    expect(find(await sheet('settlement'), 'ZZTEST, Changed mind')).toBeUndefined();
    // An empty record goes with its file.
    const g = await call(OWNER, 'POST', '/api/file-chart', { section: 'closed', clientMatter: 'ZZTEST, Removed', fileType: 'MVA', outcome: 'Settled', outcomeDate: '2026-10-02' });
    await sheet('settlement');
    expect((await call(OWNER, 'POST', `/api/file-chart/${g.data.id}/delete`)).status).toBe(200);
  });

  it('lists PNCs referred out for the referral fee, with payments', async () => {
    const me = (await call(OWNER, 'GET', '/api/me')).data.member.id;
    const p = await call(OWNER, 'POST', '/api/pncs', { name: 'ZZTEST Referral', status: 'New', data: { intakeStaffId: me, firstContact: '2026-09-01' } });
    expect(p.status).toBe(201);
    const l = await env.DB.prepare("INSERT INTO counsel (id, name, firm, created_at, updated_at) VALUES ('zz-counsel', 'ZZTEST Lawyer', 'ZZTEST LLP', '2026-01-01', '2026-01-01') RETURNING id").first();
    expect(l).toBeTruthy();
    await env.DB.prepare("UPDATE pncs SET status = 'Referred', data = json_set(data, '$.receivingLawyerId', 'zz-counsel') WHERE id = ?").bind(p.data.id).run();
    await env.DB.prepare("UPDATE pnc_status_history SET at = '2026-09-15T15:00:00.000Z' WHERE pnc_id = ? AND to_status = 'Referred'").bind(p.data.id).run();

    let s = await sheet('referral');
    const r = find(s, 'ZZTEST Referral')!;
    expect([r.settledOn, r.referredTo]).toEqual(['2026-09-15', 'ZZTEST Lawyer, ZZTEST LLP']);
    const ok = await call(OWNER, 'PATCH', `/api/accounting/settlements/${r.id}`, {
      rev: r.rev, referralFeeCents: 500_000, hstCents: 65_000, feesCents: 999, // fees don't apply to referrals and are ignored
      payments: [{ payor: 'ZZTEST LLP', amountCents: 565_000, method: 'E-transfer', receivedOn: '2026-12-01' }],
    });
    expect(ok.status, JSON.stringify(ok.data)).toBe(200);
    s = await sheet('referral');
    const after = find(s, 'ZZTEST Referral')!;
    expect([after.expectedCents, after.receivedCents, after.outstandingCents, after.feesCents]).toEqual([565_000, 565_000, 0, null]);
    expect(find(await sheet('settlement'), 'ZZTEST Referral')).toBeUndefined();
  });

  it('is for the Accounting division only and starts in 2026', async () => {
    expect((await call(OWNER, 'POST', '/api/members', { name: 'ZZ Firm Only', email: LAWYER, role: 'Member', divisions: ['jdco'] })).status).toBe(201);
    expect((await call(LAWYER, 'GET', '/api/accounting/settlements')).status).toBe(403);
    expect((await call(OWNER, 'GET', '/api/accounting/settlements?year=2025')).status).toBe(400);
  });
});
