import { env } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { runMarketingScheduler } from '../src/worker/routes/mccintegrations';

// Marketing Command Centre, Phase 4: objectives, results, imports, SocialPilot reconciliation, incidents and automations. Made-up data only.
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
async function upload(user: string, kind: string, csv: string, mapping?: Json, commit = false) {
  const q = new URLSearchParams({ name: 'sample.csv', ...(mapping ? { mapping: JSON.stringify(mapping) } : {}), ...(commit ? { commit: '1' } : {}) });
  const res = await app.request(`/api/mcc/imports/${kind}?${q}`, { method: 'POST', headers: { 'x-dev-user': user, 'content-type': 'application/octet-stream', origin: 'http://localhost' }, body: csv }, env);
  return { status: res.status, data: (await res.json()) as Json };
}

let seq = 0;
async function addMember(prefix: string, role: 'Member' | 'Administrator', divisions: string[]) {
  const email = `int-${prefix}-${++seq}@example.test`;
  const r = await post(OWNER, '/api/members', { name: `${prefix} ${seq}`, email, role, divisions });
  expect(r.status).toBe(201);
  return { id: r.data.id as string, email };
}
const me = async (u: string) => (await get(u, '/api/me')).data.member.id as string;
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

async function approvedCampaign(owner: string) {
  const r = await post(owner, '/api/mcc/campaigns', {
    name: `Sample campaign ${++seq}`, brandIds: ['b-lawgirl'], ownerId: await me(owner), campaignType: 'Social', objective: 'Sample objective', audience: 'Sample audience', market: 'Ontario',
    startDate: addDays(today(), 1), endDate: addDays(today(), 60), metric: 'Sample metric', baseline: 'Not measured yet', target: 'To be approved', expectedDeliverables: 'Posts', budgetCents: 0,
  });
  expect(r.status).toBe(201);
  await post(owner, `/api/mcc/campaigns/${r.data.id}/stage`, { to: 'Proposed' });
  const ap = ((await get(OWNER, '/api/mcc/approvals')).data.approvals as Json[]).find(x => x.targetId === r.data.id)!;
  expect((await post(OWNER, `/api/mcc/approvals/${ap.id}/decide`, { decision: 'Approved' })).status).toBe(200);
  return r.data.id as string;
}
/** A scheduled deliverable, with no SocialPilot post ID recorded. */
async function scheduledDeliverable(user: string, campaignId: string, at = `${addDays(today(), 3)}T10:00`) {
  const ch = await post(OWNER, '/api/mcc/channels', { platform: 'LinkedIn', accountName: `Sample LinkedIn ${++seq}`, url: `https://social.example.test/i${seq}`, brandIds: ['b-lawgirl'], status: 'Active' });
  await post(OWNER, `/api/mcc/channels/${ch.data.id}/verify`);
  const co = (await post(user, '/api/mcc/content', { title: `Sample content ${++seq}`, campaignId, brandId: 'b-lawgirl' })).data.id as string;
  expect((await post(user, `/api/mcc/content/${co}/deliverables`, { channelId: ch.data.id })).status).toBe(201);
  const del = async () => ((await get(user, `/api/mcc/content/${co}`)).data.deliverables as Json[])[0];
  let d = await del();
  await post(user, `/api/mcc/deliverables/${d.id}/versions`, { copy: 'Sample copy', rev: d.rev });
  d = await del();
  await post(user, `/api/mcc/deliverables/${d.id}/action`, { action: 'request', kind: 'Final approval', rev: d.rev });
  const ap = ((await get(OWNER, '/api/mcc/approvals')).data.approvals as Json[]).find(x => x.targetId === d.id)!;
  expect((await post(OWNER, `/api/mcc/approvals/${ap.id}/decide`, { decision: 'Approved' })).status).toBe(200);
  d = await del();
  const s = await post(user, `/api/mcc/deliverables/${d.id}/action`, { action: 'schedule', scheduledAt: at, rev: d.rev });
  expect(s.status, JSON.stringify(s.data)).toBe(200);
  return { co, del, channelId: ch.data.id as string };
}

beforeEach(async () => { await get(OWNER, '/api/me'); });

describe('objectives and results', () => {
  it('counts a target only once approved, and shows results from recorded figures, never zero', async () => {
    const mgr = await addMember('obj', 'Administrator', ['marketing']);
    const start = addDays(today(), -20), end = addDays(today(), 40);
    const o = await post(mgr.email, '/api/mcc/objectives', { entityType: 'brand', entityId: 'b-lawgirl', metric: 'Sample inquiries', unit: 'inquiries', rollup: 'Sum', periodStart: start, periodEnd: end });
    expect(o.status).toBe(201);
    const kpi = async () => ((await get(OWNER, '/api/mcc/dashboard')).data.brands as Json[]).find(b => b.id === 'b-lawgirl')!.kpi;
    expect(await kpi()).toBeNull();
    // Submitting needs a target, source, owner and definition.
    expect((await post(mgr.email, `/api/mcc/objectives/${o.data.id}/submit`)).data.error).toMatch(/target.*source.*owner.*definition/);
    const cur = (await get(mgr.email, `/api/mcc/objectives/${o.data.id}`)).data.objective;
    expect((await put(mgr.email, `/api/mcc/objectives/${o.data.id}`, { entityType: 'brand', entityId: 'b-lawgirl', metric: 'Sample inquiries', definition: 'Sample definition', unit: 'inquiries', rollup: 'Sum',
      target: 10, periodStart: start, periodEnd: end, ownerId: mgr.id, source: 'Sample source', rev: cur.rev })).status).toBe(200);
    expect((await post(mgr.email, `/api/mcc/objectives/${o.data.id}/submit`)).status).toBe(200);
    expect((await post(mgr.email, `/api/mcc/objectives/${o.data.id}/decide`, { decision: 'Approved' })).status).toBe(403);
    const alerts = (await get(OWNER, '/api/attention')).data;
    expect(JSON.stringify(alerts)).toMatch(/Target to approve/);
    expect((await post(OWNER, `/api/mcc/objectives/${o.data.id}/decide`, { decision: 'Approved' })).status).toBe(200);
    // Approved but nothing recorded: unavailable, not zero.
    expect((await kpi()).actual).toBeNull();
    expect((await kpi()).target).toBe(10);
    for (const [d, v] of [[addDays(today(), -10), 3], [addDays(today(), -3), 4]] as [string, number][])
      expect((await post(mgr.email, '/api/mcc/metrics', { entityType: 'brand', entityId: 'b-lawgirl', metric: 'Sample inquiries', value: v, periodStart: d, periodEnd: d, source: 'Sample source' })).status).toBe(201);
    expect((await kpi()).actual).toBe(7);
    // The same figure twice is refused; a future period is refused.
    expect((await post(mgr.email, '/api/mcc/metrics', { entityType: 'brand', entityId: 'b-lawgirl', metric: 'Sample inquiries', value: 3, periodStart: addDays(today(), -10), periodEnd: addDays(today(), -10), source: 'Sample source' })).status).toBe(409);
    expect((await post(mgr.email, '/api/mcc/metrics', { entityType: 'brand', entityId: 'b-lawgirl', metric: 'Sample inquiries', value: 3, periodStart: addDays(today(), 5), periodEnd: addDays(today(), 5), source: 'Sample source' })).status).toBe(400);
    // Changing an approved target sends it back for approval.
    const again = (await get(mgr.email, `/api/mcc/objectives/${o.data.id}`)).data.objective;
    const ch = await put(mgr.email, `/api/mcc/objectives/${o.data.id}`, { entityType: 'brand', entityId: 'b-lawgirl', metric: 'Sample inquiries', definition: 'Sample definition', unit: 'inquiries', rollup: 'Sum',
      target: 20, periodStart: start, periodEnd: end, ownerId: mgr.id, source: 'Sample source', rev: again.rev });
    expect(ch.data.reopened).toBe(true);
    expect(await kpi()).toBeNull();
  });

  it('lets contributors record results only for their own brands', async () => {
    const outsider = await addMember('outside', 'Member', ['marketing']);
    const r = await post(outsider.email, '/api/mcc/metrics', { entityType: 'brand', entityId: 'b-kitchen', metric: 'Sample views', value: 5, periodStart: today(), periodEnd: today(), source: 'Sample source' });
    expect(r.status).toBe(403);
  });
});

describe('analytics import', () => {
  it('asks for the columns, flags errors and duplicates, raises conflicts instead of overwriting, and undoes', async () => {
    const mgr = await addMember('imp', 'Administrator', ['marketing']);
    const d1 = addDays(today(), -5), d2 = addDays(today(), -4);
    const csv = ['Brand,Metric,Value,Date,Source', `Law Girl,Sample followers,120,${d1},Sample analytics`, `Law Girl,Sample followers,130,${d2},Sample analytics`,
      `Law Girl,Sample followers,130,${d2},Sample analytics`, `No such brand,Sample followers,5,${d1},Sample analytics`, `Law Girl,Sample followers,,${d1},Sample analytics`].join('\n');
    const first = await upload(mgr.email, 'metrics', csv);
    expect(first.data.needsMapping).toBe(true);
    expect(first.data.suggested.cols).toMatchObject({ brand: 'Brand', metric: 'Metric', value: 'Value', periodEnd: 'Date', source: 'Source' });
    const check = await upload(mgr.email, 'metrics', csv, first.data.suggested);
    expect(check.status).toBe(200);
    expect(check.data.committed).toBe(false);
    expect(check.data.toImport).toBe(2);
    expect(check.data.duplicates).toHaveLength(1);
    expect(check.data.errors.map((e: Json) => e.message).join(' ')).toMatch(/isn’t in the directory.*never recorded as zero/);
    expect((await get(mgr.email, '/api/mcc/metrics?type=brand&id=b-lawgirl')).data.metrics.filter((m: Json) => m.metric === 'Sample followers')).toHaveLength(0);
    const done = await upload(mgr.email, 'metrics', csv, first.data.suggested, true);
    expect(done.data.committed).toBe(true);
    expect((await get(mgr.email, '/api/mcc/metrics?type=brand&id=b-lawgirl')).data.metrics.filter((m: Json) => m.metric === 'Sample followers')).toHaveLength(2);
    // The same file again changes nothing.
    expect((await upload(mgr.email, 'metrics', csv, first.data.suggested, true)).status).toBe(400);
    // A different figure for a recorded period becomes a conflict; choosing the file's value updates it.
    const changed = ['Brand,Metric,Value,Date,Source', `Law Girl,Sample followers,125,${d1},Sample analytics`].join('\n');
    const c2 = await upload(mgr.email, 'metrics', changed, first.data.suggested, true);
    expect(c2.data.conflictsOpened).toBe(1);
    const conf = ((await get(mgr.email, '/api/mcc/conflicts')).data.conflicts as Json[]).find(x => x.externalValue === '125')!;
    expect(conf.momentumValue).toBe('120');
    expect((await post(mgr.email, `/api/mcc/conflicts/${conf.id}/resolve`, { use: 'external' })).status).toBe(200);
    expect(((await get(mgr.email, '/api/mcc/metrics?type=brand&id=b-lawgirl')).data.metrics as Json[]).find(m => m.periodEnd === d1 && m.metric === 'Sample followers')!.value).toBe(125);
    // Password columns are never read.
    expect((await upload(mgr.email, 'metrics', 'Brand,Metric,Value,Date,Source,Password\nLaw Girl,x,1,2026-01-01,y,z', { cols: { brand: 'Brand', metric: 'Metric', value: 'Password', periodEnd: 'Date', source: 'Source' }, fixed: {} })).status).toBe(400);
    // Undo removes what the import added.
    expect((await post(mgr.email, `/api/mcc/imports/metrics/${done.data.importId}/undo`)).data.removed).toBe(2);
    expect((await get(mgr.email, '/api/mcc/metrics?type=brand&id=b-lawgirl')).data.metrics.filter((m: Json) => m.metric === 'Sample followers')).toHaveLength(0);
    // Contributors can't import.
    const contrib = await addMember('contrib', 'Member', ['marketing']);
    expect((await upload(contrib.email, 'metrics', csv)).status).toBe(403);
  });
});

describe('SocialPilot reconciliation', () => {
  it('fills blanks, raises conflicts and failed-post incidents without overwriting or duplicating', async () => {
    const mgr = await addMember('sp', 'Administrator', ['marketing']);
    const camp = await approvedCampaign(mgr.email);
    const at = `${addDays(today(), 3)}T10:00`;
    const { del, co } = await scheduledDeliverable(mgr.email, camp, at);
    const d = await del();
    const other = `${addDays(today(), 4)}T09:30`;
    const csv = ['Post ID,Momentum ID,Account,Scheduled,Status', `SP-${seq}-1,${d.id},Sample account,${other},Failed`, `SP-${seq}-2,,Unknown account,${other},Scheduled`].join('\n');
    const first = await upload(mgr.email, 'socialpilot', csv);
    expect(first.data.suggested.cols).toMatchObject({ postId: 'Post ID', momentumId: 'Momentum ID', account: 'Account', status: 'Status' });
    const mapping = { cols: { ...first.data.suggested.cols, scheduledAt: 'Scheduled' }, fixed: {} };
    const check = await upload(mgr.email, 'socialpilot', csv, mapping);
    expect(check.data.fills).toBe(1);
    expect(check.data.conflicts).toHaveLength(1);
    expect(check.data.incidents).toBe(1);
    expect(check.data.notes.map((n: Json) => n.message).join(' ')).toMatch(/isn’t linked to anything in Momentum/);
    const done = await upload(mgr.email, 'socialpilot', csv, mapping, true);
    expect(done.data.committed).toBe(true);
    let now = await del();
    expect(now.externalId).toBe(`SP-${seq}-1`);
    expect(now.scheduledAt).toBe(at); // not overwritten
    const inc = () => get(mgr.email, '/api/mcc/incidents');
    const open = ((await inc()).data.incidents as Json[]).filter(i => i.dedupe === `socialpilot:SP-${seq}-1`);
    expect(open).toHaveLength(1);
    // Importing again: the same incident counts another occurrence; no second conflict.
    await upload(mgr.email, 'socialpilot', csv, mapping, true);
    const again = ((await inc()).data.incidents as Json[]).filter(i => i.dedupe === `socialpilot:SP-${seq}-1`);
    expect(again).toHaveLength(1);
    expect(again[0].retryCount).toBe(1);
    const conflicts = ((await get(mgr.email, '/api/mcc/conflicts')).data.conflicts as Json[]).filter(x => x.entityId === d.id);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].link).toBe(`mc-content/${co}`);
    // Keep SocialPilot's time.
    expect((await post(mgr.email, `/api/mcc/conflicts/${conflicts[0].id}/resolve`, { use: 'external', note: 'Moved in SocialPilot' })).status).toBe(200);
    now = await del();
    expect(now.scheduledAt).toBe(other);
    // Resolving the incident needs a note of what was done.
    expect((await post(mgr.email, `/api/mcc/incidents/${open[0].id}/resolve`, {})).status).toBe(400);
    expect((await post(mgr.email, `/api/mcc/incidents/${open[0].id}/resolve`, { resolution: 'Reconnected the sample account and rescheduled' })).status).toBe(200);
    // Rescheduling with its own post ID is fine (only another deliverable can't reuse it).
    expect((await post(mgr.email, `/api/mcc/deliverables/${now.id}/action`, { action: 'schedule', scheduledAt: other, externalId: `SP-${seq}-1`, rev: now.rev })).status).toBe(200);
    // Imports are listed for undo.
    const imports = (await get(mgr.email, '/api/mcc/imports/socialpilot')).data.imports as Json[];
    expect(imports.length).toBeGreaterThanOrEqual(1);
    const integ = (await get(mgr.email, '/api/mcc/integrations')).data;
    expect(integ.socialpilot.apiAccess).toBe('Not confirmed');
    expect((await put(mgr.email, '/api/mcc/integrations/socialpilot', { apiAccess: 'Not confirmed', plan: '', notes: '' })).status).toBe(403);
    expect((await put(OWNER, '/api/mcc/integrations/socialpilot', { apiAccess: 'Not confirmed', plan: 'Sample plan', notes: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEF' })).status).toBe(400);
  });
});

describe('automations', () => {
  it('start switched off, are logged, never create the same task twice, and can be turned off', async () => {
    const mgr = await addMember('auto', 'Administrator', ['marketing']);
    const contrib = await addMember('autoc', 'Member', ['marketing']);
    const list = async () => (await get(OWNER, '/api/mcc/automations')).data.automations as Json[];
    expect((await list()).every(x => !x.enabled)).toBe(true);
    expect((await put(contrib.email, '/api/mcc/automations/weekly-review', { enabled: true })).status).toBe(403);
    // A test run creates the week's review tasks for managers; a second run creates nothing.
    const r1 = await post(OWNER, '/api/mcc/automations/weekly-review/run');
    expect(r1.data.status).toBe('Done');
    const mine = async () => ((await get(mgr.email, '/api/mcc/tasks?assignee=me')).data.tasks as Json[]).filter(t => /Weekly planning review/.test(t.title));
    expect(await mine()).toHaveLength(1);
    expect((await post(OWNER, '/api/mcc/automations/weekly-review/run')).data.status).toBe('Nothing to do');
    expect(await mine()).toHaveLength(1);
    expect(((await list()).find(x => x.key === 'weekly-review')!.runs as Json[]).length).toBe(2);
    // The monthly report automation drafts last month's report.
    const r2 = await post(OWNER, '/api/mcc/automations/monthly-report/run');
    expect(r2.data.status).not.toBe('Failed');
    const [y, m] = today().split('-').map(Number);
    const prior = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    expect(((await get(OWNER, '/api/mcc/reports')).data.reports as Json[]).some(r => r.period === prior)).toBe(true);
    // The scheduler runs only switched-on automations, once a day.
    expect((await put(OWNER, '/api/mcc/automations/metric-capture', { enabled: true })).status).toBe(200);
    const camp = await approvedCampaign(mgr.email);
    const { del } = await scheduledDeliverable(mgr.email, camp);
    let d = await del();
    await post(mgr.email, `/api/mcc/deliverables/${d.id}/action`, { action: 'published', publishedUrl: 'https://social.example.test/post', rev: d.rev });
    d = await del();
    expect((await post(mgr.email, `/api/mcc/deliverables/${d.id}/action`, { action: 'verify', rev: d.rev })).status).toBe(200);
    await env.DB.prepare('UPDATE mc_deliverables SET verified_at = ? WHERE id = ?').bind(`${addDays(today(), -8)}T15:00:00.000Z`, d.id).run();
    await runMarketingScheduler(env);
    const results = async () => ((await get(mgr.email, '/api/mcc/tasks?assignee=me')).data.tasks as Json[]).filter(t => t.deliverableId === d.id && /7-day results/.test(t.title));
    expect(await results()).toHaveLength(1);
    await env.DB.prepare("UPDATE mc_automations SET last_run_at = NULL").run();
    await runMarketingScheduler(env);
    expect(await results()).toHaveLength(1);
    expect((await put(OWNER, '/api/mcc/automations/metric-capture', { enabled: false })).status).toBe(200);
  });
});
