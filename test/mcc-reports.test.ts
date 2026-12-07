import { env } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';

// Marketing Command Centre, Phase 3: launch gates, assets, specialist workflows, workload, budget, dashboard and reports. Made-up data only.
const OWNER = 'owner@example.test';
type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
  const data = (res.headers.get('content-type') || '').includes('json') ? ((await res.json()) as Json) : ({ text: await res.text() } as Json);
  return { status: res.status, data };
}
const get = (u: string, p: string) => call(u, 'GET', p);
const post = (u: string, p: string, b: unknown = {}) => call(u, 'POST', p, b);
const put = (u: string, p: string, b: unknown) => call(u, 'PUT', p, b);

let seq = 0;
async function addMember(prefix: string, role: 'Member' | 'Administrator', divisions: string[]) {
  const email = `rep-${prefix}-${++seq}@example.test`;
  const r = await post(OWNER, '/api/members', { name: `${prefix} ${seq}`, email, role, divisions });
  expect(r.status).toBe(201);
  return { id: r.data.id as string, email };
}
const me = async (u: string) => (await get(u, '/api/me')).data.member.id as string;
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const brandBody = (b: Json) => ({
  parentId: b.parentId ?? null, name: b.name, category: b.category, status: b.status, priority: b.priority, mandate: b.mandate, legalEntity: b.legalEntity,
  markets: b.markets, practiceAreas: b.practiceAreas, ownerId: b.ownerId ?? null, objectives: b.objectives, tagline: b.tagline, guidelines: b.guidelines,
  launchDate: b.launchDate, toConfirm: b.toConfirm, restricted: b.restricted, legacyBrand: b.legacyBrand, sort: b.sort, rev: b.rev,
});
const proposal = (ownerId: string, extra: Json = {}) => ({
  name: `Sample campaign ${++seq}`, brandIds: ['b-lawgirl'], ownerId, campaignType: 'Social', objective: 'Sample objective', audience: 'Sample audience', market: 'Ontario',
  startDate: addDays(today(), 1), endDate: addDays(today(), 60), metric: 'Sample metric', baseline: 'Not measured yet', target: 'To be approved', expectedDeliverables: 'Posts', budgetCents: 0, ...extra,
});
async function approvedCampaign(owner: string, extra: Json = {}) {
  const r = await post(owner, '/api/mcc/campaigns', proposal(await me(owner), extra));
  expect(r.status).toBe(201);
  expect((await post(owner, `/api/mcc/campaigns/${r.data.id}/stage`, { to: 'Proposed' })).status).toBe(200);
  const ap = ((await get(OWNER, '/api/mcc/approvals')).data.approvals as Json[]).find(x => x.targetId === r.data.id)!;
  expect((await post(OWNER, `/api/mcc/approvals/${ap.id}/decide`, { decision: 'Approved' })).status).toBe(200);
  return r.data.id as string;
}
async function readyChannel(brandIds: string[], platform = 'LinkedIn') {
  const r = await post(OWNER, '/api/mcc/channels', { platform, accountName: `Sample ${platform} ${++seq}`, url: `https://social.example.test/r${seq}`, brandIds, status: 'Active' });
  expect(r.status).toBe(201);
  await post(OWNER, `/api/mcc/channels/${r.data.id}/verify`);
  return r.data.id as string;
}
/** A deliverable with an approved version, ready to schedule apart from any specialist checks. */
async function approvedDeliverable(user: string, campaignId: string, brandId: string) {
  const ch = await readyChannel([brandId]);
  const co = (await post(user, '/api/mcc/content', { title: `Sample content ${++seq}`, campaignId, brandId })).data.id as string;
  expect((await post(user, `/api/mcc/content/${co}/deliverables`, { channelId: ch })).status).toBe(201);
  const del = async () => ((await get(user, `/api/mcc/content/${co}`)).data.deliverables as Json[])[0];
  let d = await del();
  await post(user, `/api/mcc/deliverables/${d.id}/versions`, { copy: 'Sample copy', rev: d.rev });
  d = await del();
  await post(user, `/api/mcc/deliverables/${d.id}/action`, { action: 'request', kind: 'Final approval', rev: d.rev });
  const ap = ((await get(OWNER, '/api/mcc/approvals')).data.approvals as Json[]).find(x => x.targetId === d.id)!;
  expect((await post(OWNER, `/api/mcc/approvals/${ap.id}/decide`, { decision: 'Approved' })).status).toBe(200);
  return { co, del };
}
const fullChecklist = (extra: Json = {}) => Object.fromEntries(['Logo', 'Colour palette', 'Typography', 'Tagline', 'Voice', 'Approved claims', 'Website', 'Assets', 'Disclaimers']
  .map(k => [k, { state: 'Not applicable', note: 'Sample: uses the parent brand' }]).concat(Object.entries(extra)));

beforeEach(async () => { await get(OWNER, '/api/me'); });

describe('brand launch gates', () => {
  it('activates a brand only after checklist, channel plan, readiness and the executive’s approval', async () => {
    const mgr = await addMember('launch', 'Administrator', ['marketing']);
    expect((await post(mgr.email, '/api/mcc/brands', { parentId: 'b-lawgirl', name: 'Sample live series', category: 'Content series', status: 'Active' })).status).toBe(400);
    const id = (await post(mgr.email, '/api/mcc/brands', { parentId: 'b-lawgirl', name: 'Sample live series', category: 'Content series', status: 'Planned', ownerId: mgr.id })).data.id;
    const act = await post(mgr.email, `/api/mcc/launches/${id}/activate`);
    expect(act.status).toBe(409);
    expect(act.data.error).toMatch(/checklist.*channel plan.*approved/);
    expect((await put(mgr.email, `/api/mcc/launches/${id}`, { checklist: { Logo: { state: 'Not applicable' } }, rev: 0 })).status).toBe(400); // N/A needs a reason
    expect((await put(mgr.email, `/api/mcc/launches/${id}`, { checklist: fullChecklist(), channelPlan: 'Sample plan: Instagram weekly', rev: 0 })).status).toBe(200);
    expect((await post(mgr.email, `/api/mcc/launches/${id}/decide`, { decision: 'Approve' })).status).toBe(403);
    expect((await post(OWNER, `/api/mcc/launches/${id}/decide`, { decision: 'Approve' })).status).toBe(409); // not submitted as ready
    expect((await post(mgr.email, `/api/mcc/launches/${id}/ready`)).status).toBe(200);
    expect((await post(OWNER, `/api/mcc/launches/${id}/decide`, { decision: 'Approve' })).status).toBe(200);
    // A change to the plan after approval sends it back.
    let l = (await get(mgr.email, `/api/mcc/launches/${id}`)).data.launch;
    const ch = await put(mgr.email, `/api/mcc/launches/${id}`, { checklist: l.checklist, channelPlan: 'Sample plan: Instagram and TikTok', rev: l.rev });
    expect(ch.data.reset).toBe(true);
    expect((await post(mgr.email, `/api/mcc/launches/${id}/activate`)).status).toBe(409);
    await post(mgr.email, `/api/mcc/launches/${id}/ready`);
    await post(OWNER, `/api/mcc/launches/${id}/decide`, { decision: 'Approve' });
    expect((await post(mgr.email, `/api/mcc/launches/${id}/activate`)).status).toBe(200);
    const b = (await get(mgr.email, `/api/mcc/brands/${id}`)).data.brand;
    expect(b.status).toBe('Active');
    expect(b.launchDate).toBe(today());
    l = (await get(mgr.email, `/api/mcc/launches/${id}`)).data;
    expect(l.history.map((h: Json) => h.action)).toContain('Brand made active');
  });

  it('AT05: a future jurisdiction stays closed to marketing until the executive records legal clearance', async () => {
    const mgr = await addMember('juris', 'Administrator', ['marketing']);
    const id = (await post(OWNER, '/api/mcc/brands', { parentId: 'b-jdlaw', name: 'Sample Province', category: 'Jurisdiction', status: 'Planned', ownerId: mgr.id, practiceAreas: ['Property insurance'] })).data.id;
    // Marketing there is refused while it isn't active.
    const camp = (await post(mgr.email, '/api/mcc/campaigns', proposal(mgr.id, { brandIds: [id], practiceArea: 'Property insurance' }))).data.id;
    const p = await post(mgr.email, `/api/mcc/campaigns/${camp}/stage`, { to: 'Proposed' });
    expect(p.status).toBe(400);
    expect(p.data.error).toMatch(/isn’t approved for marketing/);
    await put(mgr.email, `/api/mcc/launches/${id}`, { checklist: fullChecklist(), channelPlan: 'Sample plan', rev: 0 });
    await post(mgr.email, `/api/mcc/launches/${id}/ready`);
    await post(OWNER, `/api/mcc/launches/${id}/decide`, { decision: 'Approve' });
    let act = await post(mgr.email, `/api/mcc/launches/${id}/activate`);
    expect(act.data.error).toMatch(/licensing reference/);
    expect((await post(OWNER, `/api/mcc/launches/${id}/legal`)).status).toBe(400);
    let l = (await get(mgr.email, `/api/mcc/launches/${id}`)).data.launch;
    await put(mgr.email, `/api/mcc/launches/${id}`, { checklist: l.checklist, channelPlan: 'Sample plan', licensingRef: 'Sample authorization ref', entityName: 'Sample LLP', advertisingNote: 'Sample rules reviewed', rev: l.rev });
    expect((await post(mgr.email, `/api/mcc/launches/${id}/legal`)).status).toBe(403);
    expect((await post(OWNER, `/api/mcc/launches/${id}/legal`)).status).toBe(200);
    act = await post(mgr.email, `/api/mcc/launches/${id}/activate`);
    expect(act.data.error).toMatch(/hasn’t been approved/); // the legal fields changed after approval
    await post(mgr.email, `/api/mcc/launches/${id}/ready`);
    await post(OWNER, `/api/mcc/launches/${id}/decide`, { decision: 'Approve' });
    expect((await post(mgr.email, `/api/mcc/launches/${id}/activate`)).status).toBe(200);
    expect((await post(mgr.email, `/api/mcc/campaigns/${camp}/stage`, { to: 'Proposed' })).status).toBe(200);
  });
});

describe('asset library', () => {
  it('binds approval to a version, keeps identity approvals with the executive and hides restricted assets', async () => {
    const mgr = await addMember('assets', 'Administrator', ['marketing']);
    const r = await post(mgr.email, '/api/mcc/assets', { title: 'Sample logo', assetType: 'Logo', brandIds: ['b-kitchen'], link: 'https://files.example.test/logo-v1.png' });
    expect(r.status).toBe(201);
    expect((await post(mgr.email, '/api/mcc/assets', { title: 'No file', assetType: 'Other', brandIds: ['b-kitchen'] })).status).toBe(400);
    expect((await post(OWNER, `/api/mcc/assets/${r.data.id}/approve`)).status).toBe(400); // usage rights first
    let s = (await get(mgr.email, `/api/mcc/assets/${r.data.id}`)).data.asset;
    await put(mgr.email, `/api/mcc/assets/${r.data.id}`, { title: s.title, assetType: s.assetType, brandIds: s.brandIds, usageRights: 'Sample: all JD channels', rev: s.rev });
    expect((await post(mgr.email, `/api/mcc/assets/${r.data.id}/approve`)).status).toBe(403);
    expect((await post(OWNER, `/api/mcc/assets/${r.data.id}/approve`)).status).toBe(200);
    s = (await get(mgr.email, `/api/mcc/assets/${r.data.id}`)).data.asset;
    expect(s.status).toBe('Approved');
    expect((await post(mgr.email, `/api/mcc/assets/${r.data.id}/version`, { link: 'https://files.example.test/logo-v2.png', note: 'Sample tweak', rev: s.rev })).status).toBe(200);
    const after = (await get(mgr.email, `/api/mcc/assets/${r.data.id}`)).data;
    expect(after.asset.status).toBe('Draft');
    expect(after.asset.version).toBe(2);
    expect(after.versions.map((v: Json) => [v.version, !!v.approvedAt])).toEqual([[2, false], [1, true]]);
    // AT10: an asset for the restricted property portfolio is invisible to marketing staff without Properties access.
    const prop = await post(OWNER, '/api/mcc/assets', { title: 'Sample property photos', assetType: 'Photography', brandIds: ['b-hold-props'], link: 'https://files.example.test/p.zip' });
    expect(prop.status).toBe(201);
    expect(((await get(mgr.email, '/api/mcc/assets')).data.assets as Json[]).some(x => x.id === prop.data.id)).toBe(false);
    expect((await get(mgr.email, `/api/mcc/assets/${prop.data.id}`)).status).toBe(404);
    expect(((await get(OWNER, '/api/mcc/assets')).data.assets as Json[]).some(x => x.id === prop.data.id)).toBe(true);
  });
});

describe('specialist workflows', () => {
  it('blocks product launch content until readiness is checked and the executive records the go decision', async () => {
    const mgr = await addMember('product', 'Administrator', ['marketing']);
    const camp = await approvedCampaign(mgr.email, { campaignType: 'Product launch', brandIds: ['b-pls-validate'] });
    await post(mgr.email, `/api/mcc/campaigns/${camp}/stage`, { to: 'In progress' });
    const { del } = await approvedDeliverable(mgr.email, camp, 'b-pls-validate');
    let d = await del();
    expect(d.problems.join(' ')).toMatch(/Launch readiness.*go decision/);
    // Pricing isn't recorded until approved.
    const sp = (await get(mgr.email, `/api/mcc/campaigns/${camp}/specialist`)).data.specialist;
    expect((await put(mgr.email, `/api/mcc/campaigns/${camp}/specialist`, { fields: { product: 'Sample module', pricingStatus: 'Pending', pricing: '$99' }, rev: sp.rev })).status).toBe(400);
    expect((await put(mgr.email, `/api/mcc/campaigns/${camp}/specialist`, { fields: { product: 'Sample module', pricingStatus: 'Pending' }, rev: sp.rev })).status).toBe(200);
    for (const key of ['productReady', 'legalReview', 'websiteTested', 'messaging', 'analyticsEvents', 'supportHandoff'])
      expect((await post(mgr.email, `/api/mcc/campaigns/${camp}/specialist/check`, { key, done: true })).status).toBe(200);
    expect((await post(mgr.email, `/api/mcc/campaigns/${camp}/specialist/check`, { key: 'go', done: true })).status).toBe(403);
    d = await del();
    expect(d.problems).toEqual(['No go decision recorded by the executive.']);
    expect((await post(OWNER, `/api/mcc/campaigns/${camp}/specialist/check`, { key: 'go', done: true, note: 'Sample go' })).status).toBe(200);
    d = await del();
    expect(d.problems).toEqual([]);
    const s = await post(mgr.email, `/api/mcc/deliverables/${d.id}/action`, { action: 'schedule', scheduledAt: `${addDays(today(), 3)}T10:00`, rev: d.rev });
    expect(s.status).toBe(200);
    // The tracker lists it under its workflow.
    const list = (await get(mgr.email, '/api/mcc/specialist?kind=Product%20launch')).data;
    expect(list.campaigns.some((x: Json) => x.id === camp && x.fields.product === 'Sample module')).toBe(true);
  });

  it('AT07: an episode needs guest consent; its derivatives keep their own deadlines and the episode completes only when they are done', async () => {
    const mgr = await addMember('podcast', 'Administrator', ['marketing']);
    const camp = await approvedCampaign(mgr.email, { campaignType: 'Podcast / video', brandIds: ['b-lg-podcast'] });
    await post(mgr.email, `/api/mcc/campaigns/${camp}/stage`, { to: 'In progress' });
    const sp = (await get(mgr.email, `/api/mcc/campaigns/${camp}/specialist`)).data.specialist;
    await put(mgr.email, `/api/mcc/campaigns/${camp}/specialist`, { fields: { episodeNumber: '12', guest: 'Sample Guest' }, rev: sp.rev });
    const { co, del } = await approvedDeliverable(mgr.email, camp, 'b-lg-podcast');
    expect((await del()).problems.join(' ')).toMatch(/consent.*|captions/i);
    await post(mgr.email, `/api/mcc/campaigns/${camp}/specialist/check`, { key: 'consent', done: true, note: 'Sample release on file' });
    await post(mgr.email, `/api/mcc/campaigns/${camp}/specialist/check`, { key: 'captions', done: true });
    expect((await del()).problems).toEqual([]);
    // A second derivative with its own due date.
    const clip = await readyChannel(['b-lg-podcast'], 'YouTube');
    await post(mgr.email, `/api/mcc/content/${co}/deliverables`, { channelId: clip, dueDate: addDays(today(), 9) });
    const ds = (await get(mgr.email, `/api/mcc/content/${co}`)).data.deliverables as Json[];
    expect(new Set(ds.map(x => x.dueDate)).size).toBe(2);
    const content = (await get(mgr.email, `/api/mcc/content/${co}`)).data.content;
    const done = await put(mgr.email, `/api/mcc/content/${co}`, { title: content.title, campaignId: camp, brandId: 'b-lg-podcast', status: 'Complete', rev: content.rev });
    expect(done.status).toBe(409);
    expect(done.data.error).toMatch(/2 required deliverables are still open/);
  });
});

describe('workload, budget and the dashboard', () => {
  it('flags overload from estimated hours against capacity, and keeps currencies apart', async () => {
    const mgr = await addMember('wl', 'Administrator', ['marketing']);
    const staff = await addMember('staff', 'Member', ['marketing']);
    const camp = await approvedCampaign(mgr.email, { brandIds: ['b-kitchen'], budgetCents: 100000, currency: 'CAD' });
    for (const h of [6, 5]) expect((await post(mgr.email, '/api/mcc/tasks', { title: `Sample ${h}h`, campaignId: camp, assigneeId: staff.id, dueDate: addDays(today(), 2), effortHours: h })).status).toBe(201);
    await post(mgr.email, '/api/mcc/tasks', { title: 'Sample unassigned', campaignId: camp, dueDate: addDays(today(), 3) });
    expect((await put(staff.email, `/api/mcc/capacity/${staff.id}`, { weeklyHours: 10 })).status).toBe(403);
    expect((await put(mgr.email, `/api/mcc/capacity/${staff.id}`, { weeklyHours: 10 })).status).toBe(200);
    const wl = (await get(mgr.email, '/api/mcc/workload')).data;
    const row = (wl.people as Json[]).find(p => p.id === staff.id)!;
    expect([row.weekHours, row.capacity, row.overloaded, row.load]).toEqual([11, 10, true, 110]);
    expect((wl.unassigned as Json[]).some(x => x.title === 'Sample unassigned')).toBe(true);
    // Spend in two currencies: variance uses only the budget's currency.
    for (const [currency, amountCents] of [['CAD', 30000], ['USD', 5000]] as const)
      expect((await post(OWNER, '/api/expenses', { scope: 'marketing', campaignId: camp, brand: 'JD in the Kitchen', date: today(), provider: 'Sample vendor', currency, amountCents, payStatus: 'Unknown' })).status).toBe(201);
    const bud = (await get(mgr.email, '/api/mcc/budget')).data;
    const b = (bud.campaigns as Json[]).find(x => x.id === camp)!;
    expect([b.actual.CAD, b.actual.USD, b.varianceCents, b.otherCurrency]).toEqual([30000, 5000, -70000, ['USD']]);
    const kitchen = (bud.byBrand as Json[]).find(x => x.id === 'b-kitchen')!;
    expect(kitchen.approved.CAD).toBeGreaterThanOrEqual(100000);
    expect(kitchen.actual.USD).toBeGreaterThanOrEqual(5000);
    const csv = await get(mgr.email, '/api/mcc/budget.csv');
    expect(csv.status).toBe(200);
  });

  it('AT12: dashboard counts are the records behind them, filters narrow them, and missing measures are not zero', async () => {
    const mgr = await addMember('dash', 'Administrator', ['marketing']);
    const camp = await approvedCampaign(mgr.email, { brandIds: ['b-cbpla'] });
    await post(mgr.email, `/api/mcc/campaigns/${camp}/stage`, { to: 'In progress' });
    await post(mgr.email, '/api/mcc/tasks', { title: 'Sample overdue dash', campaignId: camp, assigneeId: mgr.id, dueDate: addDays(today(), -3) });
    const all = (await get(OWNER, '/api/mcc/dashboard')).data;
    const only = (await get(OWNER, '/api/mcc/dashboard?brand=b-cbpla')).data;
    expect(only.tiles.active.length).toBeLessThanOrEqual(all.tiles.active.length);
    expect(only.tiles.active.some((x: Json) => x.link === `campaign/${camp}`)).toBe(true);
    expect(only.tiles.overdue.some((x: Json) => x.title === 'Sample overdue dash')).toBe(true);
    expect((await get(OWNER, '/api/mcc/dashboard?brand=b-kitchen')).data.tiles.overdue.some((x: Json) => x.title === 'Sample overdue dash')).toBe(false);
    const row = (only.brands as Json[]).find(r => r.id === 'b-cbpla')!;
    expect(row.kpi).toBeNull();
    expect(row.overdue).toBeGreaterThanOrEqual(1);
    expect(['Amber', 'Red']).toContain(row.health.level);
    expect(all.brands.length).toBe(7);
  });
});

describe('monthly reports', () => {
  it('AT13: a submitted report keeps its figures after later edits, and only the executive approves it', async () => {
    const mgr = await addMember('report', 'Administrator', ['marketing']);
    const staff = await addMember('viewer', 'Member', ['marketing']);
    const period = addDays(`${today().slice(0, 7)}-01`, -1).slice(0, 7);
    expect((await post(staff.email, '/api/mcc/reports', { period })).status).toBe(403);
    expect((await post(mgr.email, '/api/mcc/reports', { period: addDays(today(), 40).slice(0, 7) })).status).toBe(400);
    const r = await post(mgr.email, '/api/mcc/reports', { period });
    expect(r.status).toBe(201);
    expect((await post(mgr.email, '/api/mcc/reports', { period })).status).toBe(409);
    let rep = (await get(mgr.email, `/api/mcc/reports/${r.data.id}`)).data.report;
    expect(rep.snapshot.scorecard.length).toBe(7); // the seven primary brands; restricted records below them are left out
    expect(rep.snapshot.excludesRestricted).toBe(true);
    expect((await post(mgr.email, `/api/mcc/reports/${r.data.id}/submit`)).status).toBe(400);
    await put(mgr.email, `/api/mcc/reports/${r.data.id}`, { summary: 'Sample summary', risks: '', decisions: '', nextPlan: 'Sample plan', rev: rep.rev });
    expect((await post(mgr.email, `/api/mcc/reports/${r.data.id}/submit`)).status).toBe(200);
    rep = (await get(mgr.email, `/api/mcc/reports/${r.data.id}`)).data.report;
    const frozen = JSON.stringify(rep.snapshot);
    // Later activity doesn't change it, and it can't be refreshed or edited.
    await approvedCampaign(mgr.email, { brandIds: ['b-kitchen'] });
    expect((await post(mgr.email, `/api/mcc/reports/${r.data.id}/refresh`)).status).toBe(409);
    expect((await put(mgr.email, `/api/mcc/reports/${r.data.id}`, { summary: 'Changed', nextPlan: 'x', rev: rep.rev })).status).toBe(409);
    expect(JSON.stringify((await get(mgr.email, `/api/mcc/reports/${r.data.id}`)).data.report.snapshot)).toBe(frozen);
    expect((await post(mgr.email, `/api/mcc/reports/${r.data.id}/decide`, { decision: 'Approved' })).status).toBe(403);
    expect((await post(OWNER, `/api/mcc/reports/${r.data.id}/decide`, { decision: 'Returned' })).status).toBe(400);
    expect((await post(OWNER, `/api/mcc/reports/${r.data.id}/decide`, { decision: 'Approved', comment: 'Sample ok' })).status).toBe(200);
    const csv = await get(mgr.email, `/api/mcc/reports/${r.data.id}/csv`);
    expect(csv.status).toBe(200);
    expect(csv.data.text).toContain('Brand,Status,Health');
  });
});
