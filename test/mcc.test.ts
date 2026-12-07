import { env } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';

// Marketing Command Centre, Phase 1: the brand registry, channels, matrix, roles, history, search, export and import. Made-up data only.
const OWNER = 'owner@example.test';
type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown, raw?: string) {
  const res = await app.request(path, {
    method, headers: { 'x-dev-user': user, 'content-type': raw === undefined ? 'application/json' : 'application/octet-stream', origin: 'http://localhost' },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  }, env);
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? ((await res.json()) as Json) : ((await res.text()) as unknown as Json);
  return { status: res.status, data, res };
}
const get = (u: string, p: string) => call(u, 'GET', p);
const post = (u: string, p: string, b?: unknown) => call(u, 'POST', p, b ?? {});
const put = (u: string, p: string, b: unknown) => call(u, 'PUT', p, b);
const del = (u: string, p: string) => call(u, 'DELETE', p);
const upload = (u: string, p: string, csv: string) => call(u, 'POST', p, undefined, csv);

let seq = 0;
async function addMember(prefix: string, role: 'Member' | 'Administrator', divisions: string[]) {
  const email = `mcc-${prefix}-${++seq}@example.test`;
  const r = await post(OWNER, '/api/members', { name: `${prefix} ${seq}`, email, role, divisions });
  expect(r.status).toBe(201);
  return { id: r.data.id as string, email };
}
const brandBody = (b: Json) => ({
  parentId: b.parentId ?? null, name: b.name, category: b.category, status: b.status, priority: b.priority, mandate: b.mandate, legalEntity: b.legalEntity,
  markets: b.markets, practiceAreas: b.practiceAreas, ownerId: b.ownerId ?? null, objectives: b.objectives, tagline: b.tagline, guidelines: b.guidelines,
  launchDate: b.launchDate, toConfirm: b.toConfirm, restricted: b.restricted, legacyBrand: b.legacyBrand, sort: b.sort, rev: b.rev,
});

beforeEach(async () => { await get(OWNER, '/api/me'); });

describe('brand registry', () => {
  it('AT01: seeds the seven primary brands and their named sub-brands, without the excluded brands', async () => {
    const { data } = await get(OWNER, '/api/mcc/brands');
    const names = (data.brands as Json[]).map(b => b.name);
    const top = (data.brands as Json[]).filter(b => !b.parentId).map(b => b.name);
    expect(top).toEqual(['JD Law', 'JD Publishing Inc.', 'Law Girl', 'JD in the Kitchen', 'The Private Lender Stack', 'Cross-Border Private Lenders Association', 'JD Holdings Corp.']);
    for (const n of ['Ontario', 'Alberta', 'British Columbia', 'California', 'Massachusetts', 'Arizona', 'The Law Girl Series', 'Mitigate', 'Empower', 'LendCheck', 'Solterra Foundation', 'Property Portfolio'])
      expect(names).toContain(n);
    for (const n of ['Move Your Business', 'The Exchange', 'Geraci Insurance Law']) expect(names).not.toContain(n);
    const ab = (data.brands as Json[]).find(b => b.id === 'b-jdlaw-ab')!;
    expect(ab.practiceAreas).toEqual(['Property insurance']);
    expect(ab.path).toBe('JD Law › Alberta');
    const pls = (data.brands as Json[]).filter(b => b.parentId === 'b-pls');
    expect(pls).toHaveLength(13);
    // Unconfirmed details are flagged, never filled in.
    expect((data.brands as Json[]).find(b => b.id === 'b-cbpla')!.toConfirm).toMatch(/acronym/i);
  });

  it('blocks cycles and duplicate names under one parent, and keeps a change history', async () => {
    const lg = (await get(OWNER, '/api/mcc/brands/b-lawgirl')).data.brand;
    // Law Girl can't move under its own podcast.
    expect((await put(OWNER, '/api/mcc/brands/b-lawgirl', { ...brandBody(lg), parentId: 'b-lg-podcast' })).status).toBe(400);
    expect((await put(OWNER, '/api/mcc/brands/b-lawgirl', { ...brandBody(lg), parentId: 'b-lawgirl' })).status).toBe(400);
    // "Canada" is fine under two different parents, but not twice under one.
    const dup = await post(OWNER, '/api/mcc/brands', { parentId: 'b-mit-lenders', name: 'canada', category: 'Market' });
    expect(dup.status).toBe(409);
    const ok = await post(OWNER, '/api/mcc/brands', { parentId: 'b-lawgirl', name: 'Law Girl Live', category: 'Program', status: 'Planned', toConfirm: 'Format and cadence.' });
    expect(ok.status).toBe(201);
    const fresh = (await get(OWNER, `/api/mcc/brands/${ok.data.id}`)).data;
    // Going active needs the launch tracker (Phase 3); moving into development doesn't.
    expect((await put(OWNER, `/api/mcc/brands/${ok.data.id}`, { ...brandBody(fresh.brand), status: 'Active' })).status).toBe(409);
    const ed = await put(OWNER, `/api/mcc/brands/${ok.data.id}`, { ...brandBody(fresh.brand), status: 'In development' });
    expect(ed.status).toBe(200);
    // A stale save is refused.
    expect((await put(OWNER, `/api/mcc/brands/${ok.data.id}`, { ...brandBody(fresh.brand), status: 'Paused' })).status).toBe(409);
    const hist = (await get(OWNER, `/api/mcc/brands/${ok.data.id}`)).data.history as Json[];
    expect(hist.map(h => h.action)).toEqual(['Edited', 'Created']);
    expect(hist[0].changes.status).toEqual(['Planned', 'In development']);
    // A brand with live sub-brands can't be archived.
    const lg2 = (await get(OWNER, '/api/mcc/brands/b-lawgirl')).data.brand;
    expect((await put(OWNER, '/api/mcc/brands/b-lawgirl', { ...brandBody(lg2), status: 'Archived' })).status).toBe(409);
  });

  it('lets only the executive and managers change brands', async () => {
    const contributor = await addMember('contrib', 'Member', ['marketing']);
    const lg = (await get(contributor.email, '/api/mcc/brands/b-lawgirl')).data.brand;
    expect((await put(contributor.email, '/api/mcc/brands/b-lawgirl', { ...brandBody(lg), tagline: 'x' })).status).toBe(403);
    expect((await post(contributor.email, '/api/mcc/brands', { name: 'New thing', category: 'Brand' })).status).toBe(403);
    const outsider = await addMember('outsider', 'Member', ['jdco']);
    expect((await get(outsider.email, '/api/mcc/brands')).status).toBe(403);
  });
});

describe('channels and the matrix', () => {
  it('AT02: a shared account is one record linked to both brands; an edit shows on both', async () => {
    const r = await post(OWNER, '/api/mcc/channels', { platform: 'Instagram', accountName: 'Sample shared', handle: '@sample.shared', brandIds: ['b-lawgirl', 'b-pub-lg'], status: 'Active' });
    expect(r.status).toBe(201);
    // The same handle again (any case, with or without @) is a duplicate.
    expect((await post(OWNER, '/api/mcc/channels', { platform: 'Instagram', handle: 'SAMPLE.shared', brandIds: ['b-kitchen'] })).status).toBe(409);
    const ch = (await get(OWNER, `/api/mcc/channels/${r.data.id}`)).data.channel;
    expect(ch.shared).toBe(true);
    expect(ch.unverified).toBe(true);
    const e = await put(OWNER, `/api/mcc/channels/${r.data.id}`, { ...ch, cadence: 'Daily', followers: null, rev: ch.rev });
    expect(e.status).toBe(200);
    for (const b of ['b-lawgirl', 'b-pub-lg']) {
      const d = (await get(OWNER, `/api/mcc/brands/${b}`)).data.channels as Json[];
      expect(d.find(x => x.id === r.data.id)).toMatchObject({ cadence: 'Daily', shared: true });
    }
    const m = (await get(OWNER, '/api/mcc/matrix')).data;
    expect((m.channels as Json[]).filter(x => x.id === r.data.id)).toHaveLength(1);
    expect(await post(OWNER, `/api/mcc/channels/${r.data.id}/verify`)).toMatchObject({ status: 200 });
    expect((await get(OWNER, `/api/mcc/channels/${r.data.id}`)).data.channel.unverified).toBe(false);
    // Not applicable is recorded per brand and platform.
    expect((await put(OWNER, '/api/mcc/matrix/na', { brandId: 'b-kitchen', platform: 'Directory', notApplicable: true, reason: 'No listings for recipes' })).status).toBe(200);
    expect(((await get(OWNER, '/api/mcc/matrix')).data.notApplicable as Json[]).some(n => n.brandId === 'b-kitchen' && n.platform === 'Directory')).toBe(true);
  });

  it('never stores passwords, and requires a date with a follower count', async () => {
    expect((await post(OWNER, '/api/mcc/channels', { platform: 'Facebook', accountName: 'Sample', notes: 'password: hunter2', brandIds: ['b-kitchen'] })).status).toBe(400);
    expect((await post(OWNER, '/api/mcc/channels', { platform: 'Facebook', accountName: 'Sample', followers: 120, brandIds: ['b-kitchen'] })).status).toBe(400);
    expect((await post(OWNER, '/api/mcc/channels', { platform: 'Facebook', accountName: 'Sample FB', passwordLocation: '1Password › Marketing', brandIds: ['b-kitchen'] })).status).toBe(201);
  });

  it('scopes contributors to their brands', async () => {
    const admin = await addMember('admin', 'Administrator', ['marketing']);
    const c = await addMember('kitchen', 'Member', ['marketing']);
    expect((await put(c.email, `/api/mcc/roles/${c.id}`, { role: 'Manager' })).status).toBe(403);
    expect((await put(admin.email, `/api/mcc/roles/${c.id}`, { role: 'Contributor', brandIds: ['b-kitchen'] })).status).toBe(200);
    // Everything below JD in the Kitchen is in scope; Law Girl isn't.
    expect((await post(c.email, '/api/mcc/channels', { platform: 'Pinterest', accountName: 'Sample recipes', brandIds: ['b-jk-recipes'] })).status).toBe(201);
    expect((await post(c.email, '/api/mcc/channels', { platform: 'Pinterest', accountName: 'Sample LG', brandIds: ['b-lawgirl'] })).status).toBe(403);
    const roles = (await get(admin.email, '/api/mcc/roles')).data.people as Json[];
    expect(roles.find(p => p.id === c.id)).toMatchObject({ role: 'Contributor', brands: ['JD in the Kitchen'] });
    expect(roles.find(p => p.id === admin.id)).toMatchObject({ role: 'Manager', set: false });
    expect(roles.find(p => p.staffRole === 'Owner')).toMatchObject({ role: 'Executive' });
  });
});

describe('restricted property portfolio', () => {
  it('is hidden from marketing staff without Properties access, in lists, search, matrix and export', async () => {
    const ch = await post(OWNER, '/api/mcc/channels', { platform: 'Property listings', accountName: 'Sample zqunit listing', url: 'https://listings.example.test/zq-1', brandIds: ['b-hold-props'] });
    expect(ch.status).toBe(201);
    const mkt = await addMember('mkt', 'Member', ['marketing']);
    const props = await addMember('props', 'Member', ['marketing', 'properties']);
    const ids = async (u: string) => ((await get(u, '/api/mcc/brands')).data.brands as Json[]).map(b => b.id);
    expect(await ids(mkt.email)).not.toContain('b-hold-props');
    expect(await ids(props.email)).toContain('b-hold-props');
    expect((await get(mkt.email, '/api/mcc/brands/b-hold-props')).status).toBe(404);
    expect((await get(mkt.email, `/api/mcc/channels/${ch.data.id}`)).status).toBe(404);
    expect(((await get(mkt.email, '/api/mcc/search?q=zqunit')).data.results as Json[])).toHaveLength(0);
    expect(((await get(props.email, '/api/mcc/search?q=zqunit')).data.results as Json[]).length).toBeGreaterThan(0);
    expect(((await get(mkt.email, '/api/mcc/matrix')).data.channels as Json[]).some(c => c.id === ch.data.id)).toBe(false);
    expect(String((await get(mkt.email, '/api/mcc/channels.csv')).data)).not.toContain('Sample zqunit listing');
    expect(String((await get(OWNER, '/api/mcc/channels.csv')).data)).toContain('Sample zqunit listing');
  });
});

describe('channel import', () => {
  it('checks the file, merges a shared account, reports duplicates and errors, and can be undone', async () => {
    await post(OWNER, '/api/mcc/channels', { platform: 'LinkedIn', accountName: 'Already there', url: 'https://www.linkedin.example.test/company/already', brandIds: ['b-cbpla'] });
    const csv = [
      'Brand,Platform,Account name,Handle,URL,Owner,Status,Followers,Password,Notes',
      'Law Girl,IG,Sample import,@sample.import,,,Active,,secret123,',
      'The Law Girl Series,Instagram,Sample import,sample.import,,,Active,,,',  // same account, second brand
      'CBPLA,LinkedIn,Already there,,https://linkedin.example.test/company/already/,,,,,',  // existing, already linked
      'JD Law > Ontario,Website,Sample site,,example.test/on,,Live,500,,',
      'Canada,Facebook,Ambiguous,,https://fb.example.test/x,,,,,',
      'Nowhere,Facebook,Unknown brand,,https://fb.example.test/y,,,,,',
      'Law Girl,Smoke signals,Bad platform,,,,,,,',
    ].join('\n');
    const dry = await upload(OWNER, '/api/mcc/import?name=sample.csv', csv);
    expect(dry.status).toBe(200);
    expect(dry.data).toMatchObject({ committed: false, rows: 7, newCount: 2, linkCount: 1 });
    expect(dry.data.duplicates).toHaveLength(1);
    expect(dry.data.errors.map((e: Json) => e.line)).toEqual([6, 7, 8]);
    expect(dry.data.errors[0].message).toMatch(/Parent > Child/);
    expect(dry.data.ignoredColumns.join(' ')).toMatch(/never stores passwords/);
    expect(dry.data.notes.some((n: Json) => /no date/.test(n.message))).toBe(true);
    // Nothing is written by the check.
    expect(((await get(OWNER, '/api/mcc/search?q=sample import')).data.results as Json[])).toHaveLength(0);

    const done = await upload(OWNER, '/api/mcc/import?name=sample.csv&commit=1', csv);
    expect(done.status).toBe(200);
    const all = (await get(OWNER, '/api/mcc/channels')).data.channels as Json[];
    const ig = all.filter(c => c.handle.replace('@', '') === 'sample.import');
    expect(ig).toHaveLength(1);
    expect(ig[0].brandIds.sort()).toEqual(['b-lawgirl', 'b-pub-lg']);
    expect(JSON.stringify(ig[0])).not.toContain('secret123');
    const site = all.find(c => c.accountName === 'Sample site')!;
    expect(site.url).toBe('https://example.test/on');
    expect(site.followers).toBeNull();

    // Edit one imported channel; undo keeps it and removes the other.
    await put(OWNER, `/api/mcc/channels/${site.id}`, { ...site, cadence: 'Weekly', rev: site.rev });
    const undo = await post(OWNER, `/api/mcc/imports/${done.data.importId}/undo`);
    expect(undo.status).toBe(200);
    expect(undo.data.removed).toBe(1);
    expect(undo.data.kept).toHaveLength(1);
    const after = (await get(OWNER, '/api/mcc/channels')).data.channels as Json[];
    expect(after.some(c => c.accountName === 'Sample import')).toBe(false);
    expect(after.some(c => c.accountName === 'Sample site')).toBe(true);
    expect((await post(OWNER, `/api/mcc/imports/${done.data.importId}/undo`)).status).toBe(409);
  });
});
