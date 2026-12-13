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

/** Rows numbered 1, 2, 3 … in the order added: each new one is one more than the one before. */
const consecutive = (nums: unknown[]) => nums.every((n, i) => typeof n === 'number' && (i === 0 || n === (nums[i - 1] as number) + 1));

describe('No. on every list', () => {
  it('numbers task tracker tasks per person', async () => {
    const me = (await call(OWNER, 'GET', '/api/me')).data;
    const myId = (me.member ?? me).id as string;
    const ids: string[] = [];
    for (const title of ['ZZTEST task C', 'ZZTEST task A', 'ZZTEST task B']) ids.push((await call(OWNER, 'POST', `/api/trackers/${myId}`, { taskDate: '2026-12-13', title })).data.id);
    const tasks = (await call(OWNER, 'GET', `/api/trackers/${myId}`)).data.tasks as Json[];
    expect(consecutive(ids.map(id => tasks.find(t => t.id === id)!.number))).toBe(true);
  });

  it('numbers clients, lawyers, marketing contacts and fax contacts in the order added', async () => {
    const cases: [string, string, (i: number) => Json, string][] = [
      ['/api/clients', '/api/clients', i => ({ lastName: `ZZTEST${i}`, firstName: 'Client' }), 'clients'],
      ['/api/counsel', '/api/counsel', i => ({ name: `ZZTEST Lawyer ${i}` }), 'counsel'],
      ['/api/marketing/contacts', '/api/marketing/contacts', i => ({ name: `ZZTEST Mk ${i}` }), 'contacts'],
      ['/api/fax/contacts', '/api/fax/contacts', i => ({ organization: `ZZTEST Fax ${i}`, fax: `416-555-01${10 + i}` }), 'contacts'],
    ];
    for (const [add, list, make, key] of cases) {
      const ids: string[] = [];
      for (const i of [1, 2, 3]) {
        const r = await call(OWNER, 'POST', add, make(i));
        expect(r.status, add).toBe(201);
        ids.push(r.data.id);
      }
      const rows = (await call(OWNER, 'GET', list)).data[key] as Json[];
      const nums = ids.map(id => rows.find(x => x.id === id)?.number);
      expect(consecutive(nums), `${add} ${JSON.stringify(nums)}`).toBe(true);
    }
  });
});

describe('No. on the remaining record lists', () => {
  it('has a stored number, unique per list, filled in for every new row', async () => {
    const tables = (await env.DB.prepare("SELECT tbl_name AS t FROM sqlite_master WHERE type = 'trigger' AND (name LIKE '%_number_added' OR name LIKE '%_list_no_added')").all<{ t: string }>()).results.map(r => r.t);
    for (const t of ['calls', 'outbound_calls', 'fax_records', 'pncs', 'message_log', 'file_chart', 'expenses', 'team_expenses', 'tasks', 'members', 'folder_items', 'import_batches',
      'corporations', 'tax_filings', 'properties', 'property_tenants', 'mk_companies', 'mk_opportunities', 'programs', 'campaigns', 'mc_tasks', 'mc_deliverables', 'mc_content', 'mc_channels',
      'mc_templates', 'mc_assets', 'mc_reports', 'mc_imports', 'mailings', 'subscribers', 'suppressions', 'email_directories', 'email_segments', 'email_templates', 'email_forms',
      'email_automations', 'email_replies', 'mc_brands', 'pub_editions', 'div_contacts', 'clients', 'counsel', 'mk_contacts', 'fax_contacts', 'personal_tasks']) expect(tables, t).toContain(t);
    // Rows that existed before (seeded brands, the signed-in people) were numbered too.
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM mc_brands WHERE number IS NULL').first<{ n: number }>())!.n).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM members WHERE number IS NULL').first<{ n: number }>())!.n).toBe(0);
  });

  it('returns the number with each list', async () => {
    const add = async (path: string, b: Json) => { const r = await call(OWNER, 'POST', path, b); expect(r.status, `${path} ${JSON.stringify(r.data)}`).toBe(201); return r.data.id as string; };
    const p1 = await add('/api/properties', { name: 'ZZTEST Lane A', address: '1 Sample Lane' });
    const p2 = await add('/api/properties', { name: 'ZZTEST Lane B', address: '2 Sample Lane' });
    const props = (await call(OWNER, 'GET', '/api/properties')).data.properties as Json[];
    expect(consecutive([p1, p2].map(id => props.find(x => x.id === id)?.number))).toBe(true);

    const c1 = await add('/api/accounting/corporations', { name: 'ZZTEST Holdings A Inc.', country: 'CA', fiscalYearEnd: '12-31' });
    const c2 = await add('/api/accounting/corporations', { name: 'ZZTEST Holdings B Inc.', country: 'CA', fiscalYearEnd: '12-31' });
    const corps = (await call(OWNER, 'GET', '/api/accounting/corporations?status=all')).data.corporations as Json[];
    expect(consecutive([c1, c2].map(id => corps.find(x => x.id === id)?.number))).toBe(true);

    const g1 = await add('/api/marketing/programs', { provider: 'ZZTEST tool A', renewalDate: '2027-01-01' });
    const g2 = await add('/api/marketing/programs', { provider: 'ZZTEST tool B', renewalDate: '2027-01-01' });
    const progs = (await call(OWNER, 'GET', '/api/marketing/programs')).data.programs as Json[];
    expect(consecutive([g1, g2].map(id => progs.find(x => x.id === id)?.number))).toBe(true);

    const k1 = await add('/api/marketing/companies', { name: 'ZZTEST Co A' });
    const k2 = await add('/api/marketing/companies', { name: 'ZZTEST Co B' });
    const cos = (await call(OWNER, 'GET', '/api/marketing/companies')).data.companies as Json[];
    expect(consecutive([k1, k2].map(id => cos.find(x => x.id === id)?.number))).toBe(true);

    const members = (await call(OWNER, 'GET', '/api/members')).data.members as Json[];
    expect(members.every(m => typeof m.number === 'number')).toBe(true);
    const brands = (await call(OWNER, 'GET', '/api/mcc/brands')).data.brands as Json[];
    expect(brands.length && brands.every(b => typeof b.number === 'number')).toBe(true);
  });
});
