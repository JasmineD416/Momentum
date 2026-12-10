import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { defaultDeadlines, latestYearEnd } from '../src/worker/routes/corporations';
import { env } from './env';

// Made-up corporations and people only.
const OWNER = 'owner@example.test';
const BOOKS = 'ac-bo@example.test';
const OUT = 'ac-out@example.test';
type Json = Record<string, any>;
const ids: Record<string, string> = {};

async function call(user: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-dev-user': user, origin: 'http://localhost' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: (type.includes('json') ? await res.json() : { text: await res.text() }) as Json };
}
const corp = async (id: string) => (await call(OWNER, 'GET', '/api/accounting/corporations?status=all')).data.corporations.find((x: Json) => x.id === id);

beforeAll(async () => {
  ids[OWNER] = (await call(OWNER, 'GET', '/api/me')).data.member.id;
  for (const [email, name, divisions] of [[BOOKS, 'Bo Sample', ['accounting']], [OUT, 'Oli Sample', ['marketing']]] as const) {
    const r = await call(OWNER, 'POST', '/api/members', { name, email, role: 'Member', divisions });
    expect(r.status).toBe(201);
    ids[email] = r.data.id;
  }
});

describe('Filing deadlines', () => {
  it('works out the usual CRA and IRS deadlines', () => {
    expect(defaultDeadlines('CRA', '2025-12-31')).toEqual({ dueDate: '2026-06-30', paymentDue: '2026-03-02' }); // Feb 28, 2026 is a Saturday
    expect(defaultDeadlines('CRA', '2026-03-31').dueDate).toBe('2026-09-30');
    expect(defaultDeadlines('IRS', '2025-12-31')).toEqual({ dueDate: '2026-04-15', paymentDue: '2026-04-15' });
    expect(defaultDeadlines('IRS', '2026-06-30').dueDate).toBe('2026-09-15');
    expect(defaultDeadlines('IRS', '2027-06-30').dueDate).toBe('2027-10-15');
    expect(latestYearEnd('12-31', '2026-12-04')).toBe('2025-12-31');
    expect(latestYearEnd('06-30', '2026-12-04')).toBe('2026-06-30');
  });
});

describe('Corporations', () => {
  it('is for the Accounting division only', async () => {
    expect((await call(OUT, 'GET', '/api/accounting/corporations')).status).toBe(403);
    expect((await call(BOOKS, 'GET', '/api/accounting/corporations')).status).toBe(200);
  });

  it('keeps PINs encrypted, shows them on request and logs each look', async () => {
    const r = await call(BOOKS, 'POST', '/api/accounting/corporations', { name: 'Sample Holdings Inc.', country: 'CA', businessNumber: '123456789RC0001', pin: '4321', description: 'Holding company', assets: '1 Sample St.', fiscalYearEnd: '12-31' });
    expect(r.status).toBe(201);
    ids.ca = r.data.id;
    const stored = (env.DB as any).raw.prepare('SELECT pin_sealed FROM corporations WHERE id = ?').get(ids.ca) as { pin_sealed: string };
    expect(stored.pin_sealed).not.toContain('4321');
    const row = await corp(ids.ca);
    expect(row.hasPin).toBe(true);
    expect(JSON.stringify(row)).not.toContain('4321');
    expect((await call(BOOKS, 'POST', `/api/accounting/corporations/${ids.ca}/pin`, {})).data.pin).toBe('4321');
    expect((await call(BOOKS, 'GET', `/api/accounting/corporations/${ids.ca}/history`)).data.history.map((h: Json) => h.action)).toContain('PIN viewed');
    // Editing without a PIN keeps it; an empty PIN removes it.
    expect((await call(BOOKS, 'PATCH', `/api/accounting/corporations/${ids.ca}`, { ...row, rev: row.rev, pin: undefined, comments: 'Sample comment' })).status).toBe(200);
    expect((await corp(ids.ca)).hasPin).toBe(true);
    expect((await call(OWNER, 'GET', '/api/accounting/corporations-export')).data.text).not.toContain('4321');
  });

  it('moves a corporation from Active to Inactive (asset sold) to Closed, with history', async () => {
    let row = await corp(ids.ca);
    expect((await call(BOOKS, 'POST', `/api/accounting/corporations/${ids.ca}/status`, { rev: row.rev, status: 'inactive', date: '2026-11-01', note: 'Sold 1 Sample St.' })).status).toBe(200);
    let list = (await call(BOOKS, 'GET', '/api/accounting/corporations?status=inactive')).data;
    expect(list.corporations.map((x: Json) => x.id)).toContain(ids.ca);
    expect(list.counts.inactive).toBe(1);
    row = await corp(ids.ca);
    expect([row.statusDate, row.statusNote]).toEqual(['2026-11-01', 'Sold 1 Sample St.']);
    expect((await call(BOOKS, 'POST', `/api/accounting/corporations/${ids.ca}/status`, { rev: row.rev - 1, status: 'closed' })).status).toBe(409);
    expect((await call(BOOKS, 'POST', `/api/accounting/corporations/${ids.ca}/status`, { rev: row.rev, status: 'closed', note: 'Articles of dissolution filed' })).status).toBe(200);
    list = (await call(BOOKS, 'GET', '/api/accounting/corporations?status=closed')).data;
    expect(list.corporations.map((x: Json) => x.id)).toContain(ids.ca);
    const hist = (await call(BOOKS, 'GET', `/api/accounting/corporations/${ids.ca}/history`)).data.history.map((h: Json) => h.action);
    expect(hist).toEqual(expect.arrayContaining(['Moved to Inactive', 'Moved to Closed']));
  });

  it('records where a corporation is incorporated and any licence to carry on business under another name', async () => {
    // The province or state must belong to the corporation's country.
    expect((await call(BOOKS, 'POST', '/api/accounting/corporations', { name: 'Sample Wrong Place Inc.', country: 'CA', jurisdiction: 'DE' })).status).toBe(400);
    const r = await call(BOOKS, 'POST', '/api/accounting/corporations', { name: 'Sample Delaware Inc.', country: 'US', fiscalYearEnd: '12-31', jurisdiction: 'DE', licenceName: 'Sample Trading Co.', licenceExpiry: '2027-03-31' });
    expect(r.status).toBe(201);
    let row = await corp(r.data.id);
    expect([row.jurisdiction, row.licenceName, row.licenceExpiry]).toEqual(['DE', 'Sample Trading Co.', '2027-03-31']);
    expect((await call(BOOKS, 'PATCH', `/api/accounting/corporations/${r.data.id}`, { name: row.name, country: 'US', fiscalYearEnd: '12-31', jurisdiction: 'NY', licenceName: '', licenceExpiry: '', rev: row.rev })).status).toBe(200);
    row = await corp(r.data.id);
    expect([row.jurisdiction, row.licenceName]).toEqual(['NY', '']);
    const hist = (await call(BOOKS, 'GET', `/api/accounting/corporations/${r.data.id}/history`)).data.history.map((h: Json) => h.detail).join(' ');
    expect(hist).toMatch(/Incorporated in/);
    expect(hist).toMatch(/Licensed business name/);
    expect((await call(BOOKS, 'POST', `/api/accounting/corporations/${r.data.id}/status`, { rev: row.rev, status: 'closed', note: 'Test done' })).status).toBe(200);
  });
});

describe('Income tax filing tracker', () => {
  it('adds this year’s returns (CRA for Canadian, IRS for American), tracks them and alerts the person responsible', async () => {
    const ca = await call(BOOKS, 'POST', '/api/accounting/corporations', { name: 'Maple Sample Ltd.', country: 'CA', fiscalYearEnd: '12-31' });
    const us = await call(BOOKS, 'POST', '/api/accounting/corporations', { name: 'Sample Realty LLC', country: 'US', businessNumber: '12-3456789', fiscalYearEnd: '12-31' });
    await call(BOOKS, 'POST', '/api/accounting/corporations', { name: 'No Year End Inc.', country: 'CA' });
    const gen = await call(BOOKS, 'POST', '/api/accounting/tax-filings/generate', {});
    expect(gen.data.added).toBe(2); // the closed corporation is left out
    expect(gen.data.skipped).toEqual(['No Year End Inc.']);
    expect((await call(BOOKS, 'POST', '/api/accounting/tax-filings/generate', {})).data.added).toBe(0);

    const cra = (await call(BOOKS, 'GET', '/api/accounting/tax-filings?authority=CRA')).data.filings;
    const irs = (await call(BOOKS, 'GET', '/api/accounting/tax-filings?authority=IRS')).data.filings;
    expect(cra.map((f: Json) => [f.corporationId, f.form, f.currency])).toEqual([[ca.data.id, 'T2', 'CAD']]);
    expect(irs.map((f: Json) => [f.corporationId, f.form, f.currency])).toEqual([[us.data.id, '1120', 'USD']]);
    expect(irs[0].dueDate).toBe(defaultDeadlines('IRS', irs[0].yearEnd).dueDate);

    // Assign it, make it overdue: the person responsible sees it in their attention centre.
    const f = irs[0];
    expect((await call(BOOKS, 'PATCH', `/api/accounting/tax-filings/${f.id}`, { ...f, rev: f.rev, ownerId: ids[BOOKS], dueDate: '2020-04-15', status: 'With accountant' })).status).toBe(200);
    expect(JSON.stringify((await call(BOOKS, 'GET', '/api/attention')).data)).toContain('Sample Realty LLC: IRS 1120');
    // Filing it stamps the date and clears the alert.
    const now = (await call(BOOKS, 'GET', '/api/accounting/tax-filings?authority=IRS')).data.filings[0];
    expect((await call(BOOKS, 'PATCH', `/api/accounting/tax-filings/${f.id}`, { ...now, rev: now.rev, status: 'Filed', confirmation: 'SAMPLE-1' })).status).toBe(200);
    const filed = (await call(BOOKS, 'GET', '/api/accounting/tax-filings?authority=IRS')).data.filings[0];
    expect(filed.filedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(JSON.stringify((await call(BOOKS, 'GET', '/api/attention')).data)).not.toContain('Sample Realty LLC: IRS 1120');

    // A final return for a closed corporation is added by hand; duplicates are refused; removal is for administrators.
    const fin = await call(BOOKS, 'POST', '/api/accounting/tax-filings', { corporationId: ids.ca, yearEnd: '2026-11-30', form: 'T2 (final return)' });
    expect(fin.status).toBe(201);
    expect((await call(BOOKS, 'POST', '/api/accounting/tax-filings', { corporationId: ids.ca, yearEnd: '2026-11-30', form: 'T2 (final return)' })).status).toBe(409);
    expect((await call(BOOKS, 'POST', `/api/accounting/tax-filings/${fin.data.id}/delete`, {})).status).toBe(403);
    expect((await call(OWNER, 'POST', `/api/accounting/corporations/${ids.ca}/delete`, {})).status).toBe(400);
    expect((await call(OUT, 'GET', '/api/accounting/tax-filings')).status).toBe(403);
  });
});
