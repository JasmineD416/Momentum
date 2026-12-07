import { env } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';

// Marketing Command Centre, Phase 2: campaigns, tasks, content, approvals, calendar and alerts. Made-up data only.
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
  const email = `ops-${prefix}-${++seq}@example.test`;
  const r = await post(OWNER, '/api/members', { name: `${prefix} ${seq}`, email, role, divisions });
  expect(r.status).toBe(201);
  return { id: r.data.id as string, email };
}
const me = async (u: string) => (await get(u, '/api/me')).data.member.id as string;
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

const proposal = (ownerId: string, extra: Json = {}) => ({
  name: 'Sample campaign', brandIds: ['b-lawgirl'], ownerId, campaignType: 'Social', objective: 'Grow the sample audience', audience: 'Sample audience', market: 'Ontario',
  startDate: addDays(today(), 1), endDate: addDays(today(), 60), metric: 'Followers (platform count)', baseline: 'Not measured yet', target: 'To be approved', expectedDeliverables: 'Posts', budgetCents: 0, ...extra,
});
async function approvedCampaign(owner: string, extra: Json = {}) {
  const ownerId = await me(owner);
  const r = await post(owner, '/api/mcc/campaigns', proposal(ownerId, extra));
  expect(r.status).toBe(201);
  expect((await post(owner, `/api/mcc/campaigns/${r.data.id}/stage`, { to: 'Proposed' })).status).toBe(200);
  const ap = ((await get(OWNER, '/api/mcc/approvals')).data.approvals as Json[]).find(x => x.targetId === r.data.id)!;
  expect((await post(OWNER, `/api/mcc/approvals/${ap.id}/decide`, { decision: 'Approved' })).status).toBe(200);
  return r.data.id as string;
}
async function readyChannel(brandIds: string[], platform = 'LinkedIn') {
  const r = await post(OWNER, '/api/mcc/channels', { platform, accountName: `Sample ${platform} ${++seq}`, url: `https://social.example.test/${seq}`, brandIds, status: 'Active' });
  expect(r.status).toBe(201);
  await post(OWNER, `/api/mcc/channels/${r.data.id}/verify`);
  return r.data.id as string;
}

beforeEach(async () => { await get(OWNER, '/api/me'); });

describe('campaign lifecycle', () => {
  it('needs a complete proposal, the executive’s approval, and keeps the older status in step', async () => {
    const mgr = await addMember('mgr', 'Administrator', ['marketing']);
    const r = await post(mgr.email, '/api/mcc/campaigns', { name: 'Thin', brandIds: ['b-kitchen'], ownerId: mgr.id });
    expect(r.status).toBe(201);
    const p = await post(mgr.email, `/api/mcc/campaigns/${r.data.id}/stage`, { to: 'Proposed' });
    expect(p.status).toBe(400);
    expect(p.data.error).toMatch(/objective.*audience/);
    const id = (await post(mgr.email, '/api/mcc/campaigns', proposal(mgr.id, { brandIds: ['b-kitchen'] }))).data.id;
    expect((await post(mgr.email, `/api/mcc/campaigns/${id}/stage`, { to: 'Proposed' })).status).toBe(200);
    // Nothing is delegated by default: the manager can't approve.
    const ap = ((await get(OWNER, '/api/mcc/approvals')).data.approvals as Json[]).find(x => x.targetId === id)!;
    expect((await post(mgr.email, `/api/mcc/approvals/${ap.id}/decide`, { decision: 'Approved' })).status).toBe(403);
    expect((await post(OWNER, `/api/mcc/approvals/${ap.id}/decide`, { decision: 'Approved' })).status).toBe(200);
    expect((await post(mgr.email, `/api/mcc/campaigns/${id}/stage`, { to: 'In progress' })).status).toBe(200);
    const old = (await get(mgr.email, `/api/marketing/campaigns/${id}`)).data.campaign;
    expect(old.status).toBe('Active');
    // Raising an approved budget needs the executive.
    const ca = (await get(mgr.email, `/api/mcc/campaigns/${id}`)).data.campaign;
    expect((await put(mgr.email, `/api/mcc/campaigns/${id}`, { ...proposal(mgr.id, { brandIds: ['b-kitchen'] }), budgetCents: 50000, rev: ca.rev })).status).toBe(403);
    // Delegation: once the executive allows it, a manager approves routine campaigns up to the limit.
    expect((await put(mgr.email, '/api/mcc/settings', { campaignLimitCents: 100000, routineContent: false })).status).toBe(403);
    expect((await put(OWNER, '/api/mcc/settings', { campaignLimitCents: 100000, routineContent: false })).status).toBe(200);
    const other = await addMember('mkt', 'Member', ['marketing']);
    const id2 = (await post(mgr.email, '/api/mcc/campaigns', proposal(other.id, { brandIds: ['b-kitchen'], budgetCents: 20000 }))).data.id;
    await post(mgr.email, `/api/mcc/campaigns/${id2}/stage`, { to: 'Proposed' });
    const ap2 = ((await get(mgr.email, '/api/mcc/approvals')).data.approvals as Json[]).find(x => x.targetId === id2)!;
    expect(ap2.mayDecide).toBe(false); // they proposed it themselves
    await put(OWNER, '/api/mcc/settings', { campaignLimitCents: null, routineContent: false });
  });

  it('AT05: blocks a practice area that isn’t authorized, and a jurisdiction that isn’t approved yet', async () => {
    const ownerId = await me(OWNER);
    const pi = await post(OWNER, '/api/mcc/campaigns', proposal(ownerId, { brandIds: ['b-jdlaw-ab'], practiceArea: 'Personal injury' }));
    expect(pi.status).toBe(400);
    expect(pi.data.error).toMatch(/Personal injury isn’t authorized.*Alberta/);
    const bc = (await post(OWNER, '/api/mcc/campaigns', proposal(ownerId, { brandIds: ['b-jdlaw-bc'], practiceArea: 'Property insurance' }))).data.id;
    const p = await post(OWNER, `/api/mcc/campaigns/${bc}/stage`, { to: 'Proposed' });
    expect(p.status).toBe(400);
    expect(p.data.error).toMatch(/British Columbia isn’t approved/);
    const ab = (await post(OWNER, '/api/mcc/campaigns', proposal(ownerId, { brandIds: ['b-jdlaw-ab'] }))).data.id;
    expect((await post(OWNER, `/api/mcc/campaigns/${ab}/stage`, { to: 'Proposed' })).data.error).toMatch(/Choose the practice area/);
  });

  it('AT18: won’t close with required work open unless the executive records an exception', async () => {
    const mgr = await addMember('closer', 'Administrator', ['marketing']);
    const id = await approvedCampaign(mgr.email, { brandIds: ['b-cbpla'] });
    await post(mgr.email, `/api/mcc/campaigns/${id}/stage`, { to: 'In progress' });
    await post(mgr.email, '/api/mcc/tasks', { title: 'Required step', campaignId: id, assigneeId: mgr.id });
    const c1 = await post(mgr.email, `/api/mcc/campaigns/${id}/stage`, { to: 'Completed', actualResults: 'Sample results' });
    expect(c1.status).toBe(409);
    expect(c1.data.error).toMatch(/Required step/);
    expect((await post(mgr.email, `/api/mcc/campaigns/${id}/stage`, { to: 'Completed', actualResults: 'x', exception: 'Moved to next quarter' })).status).toBe(403);
    expect((await post(OWNER, `/api/mcc/campaigns/${id}/stage`, { to: 'Completed', actualResults: 'x', exception: 'Moved to next quarter' })).status).toBe(200);
    // Reopening needs a reason, and is recorded.
    expect((await post(mgr.email, `/api/mcc/campaigns/${id}/stage`, { to: 'In progress' })).status).toBe(400);
    expect((await post(mgr.email, `/api/mcc/campaigns/${id}/stage`, { to: 'In progress', reason: 'More posts agreed' })).status).toBe(200);
    const hist = (await get(mgr.email, `/api/mcc/campaigns/${id}`)).data.history as Json[];
    expect(hist[0].action).toBe('Reopened: More posts agreed');
  });
});

describe('task engine', () => {
  it('AT03: template tasks with dependencies; a blocked dependency holds the next task until it is done', async () => {
    const mgr = await addMember('tpl', 'Administrator', ['marketing']);
    const id = await approvedCampaign(mgr.email);
    const g = await post(mgr.email, `/api/mcc/campaigns/${id}/generate`, { templateId: 'tpl-social' });
    expect(g.data.created).toBe(7);
    expect((await post(mgr.email, `/api/mcc/campaigns/${id}/generate`, { templateId: 'tpl-social' })).status).toBe(409);
    const tasks = (await get(mgr.email, `/api/mcc/tasks?campaign=${id}`)).data.tasks as Json[];
    const brief = tasks.find(t => t.title === 'Write the content brief')!, copy = tasks.find(t => t.title === 'Draft copy for each channel')!;
    expect(brief.state).toBe('Ready');
    expect(copy.state).toBe('Backlog');
    expect(copy.waiting).toBe(true);
    expect((await post(mgr.email, `/api/mcc/tasks/${copy.id}/state`, { to: 'In progress' })).status).toBe(409);
    // Blocked needs a reason, an owner and a review date.
    expect((await post(mgr.email, `/api/mcc/tasks/${brief.id}/state`, { to: 'Blocked', reason: 'Waiting on facts' })).status).toBe(400);
    expect((await post(mgr.email, `/api/mcc/tasks/${brief.id}/state`, { to: 'Blocked', reason: 'Waiting on facts', blockerOwnerId: mgr.id, reviewDate: addDays(today(), 2) })).status).toBe(200);
    // Done needs evidence (or a waiver from a reviewer or manager).
    expect((await post(mgr.email, `/api/mcc/tasks/${brief.id}/state`, { to: 'Done' })).status).toBe(400);
    expect((await post(mgr.email, `/api/mcc/tasks/${brief.id}/state`, { to: 'Done', evidence: 'https://docs.example.test/brief' })).status).toBe(200);
    const after = (await get(mgr.email, `/api/mcc/tasks?campaign=${id}`)).data.tasks as Json[];
    expect(after.find(t => t.id === copy.id)!.state).toBe('Ready');
    // Progress counts required tasks only.
    const ca = (await get(mgr.email, `/api/mcc/campaigns/${id}`)).data.campaign;
    expect(ca.progress).toMatchObject({ done: 1, total: 7 });
  });

  it('refuses dependency loops', async () => {
    const a = (await post(OWNER, '/api/mcc/tasks', { title: 'Loop A', brandId: 'b-kitchen' })).data.id;
    const b = (await post(OWNER, '/api/mcc/tasks', { title: 'Loop B', brandId: 'b-kitchen', dependsOn: [a] })).data.id;
    const ta = (await get(OWNER, `/api/mcc/tasks/${a}`)).data.task;
    const r = await put(OWNER, `/api/mcc/tasks/${a}`, { title: 'Loop A', brandId: 'b-kitchen', dependsOn: [b], rev: ta.rev });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/loop/);
  });

  it('AT11/AT17: recurring tasks make separate occurrences, overdue work alerts, and an archived brand stops recurrence', async () => {
    const mkt = await addMember('rec', 'Member', ['marketing']);
    const ownerId = await me(OWNER);
    const due = addDays(today(), -3);
    const t = (await post(OWNER, '/api/mcc/tasks', { title: 'Weekly sample post', brandId: 'b-lg-mm', assigneeId: mkt.id, dueDate: due, recurrence: 'Weekly', priority: 'Critical' })).data.id;
    const alerts = (await get(mkt.email, '/api/attention')).data.alerts as Json[];
    expect(alerts.some(x => x.kind === 'Overdue marketing task' && x.title === 'Weekly sample post')).toBe(true);
    expect(alerts.some(x => x.kind === 'Task assigned to you')).toBe(true);
    const crit = alerts.find(x => x.key.startsWith('mc-critical:'))!;
    expect((await post(mkt.email, '/api/attention/state', { key: crit.key, state: 'dismissed' })).status).toBe(400);
    // The executive sees the overdue critical task at once.
    expect(((await get(OWNER, '/api/attention')).data.alerts as Json[]).some(x => x.kind === 'Critical task overdue')).toBe(true);
    await post(mkt.email, `/api/mcc/tasks/${t}/state`, { to: 'Done', evidence: 'Posted' });
    const all = (await get(OWNER, '/api/mcc/tasks')).data.tasks as Json[];
    const occ = all.filter(x => x.title === 'Weekly sample post');
    expect(occ).toHaveLength(2);
    expect(new Set(occ.map(x => x.recurrenceId)).size).toBe(1);
    expect(occ.find(x => x.id !== t)!.dueDate).toBe(addDays(due, 7));
    // Archive the brand: finishing the next occurrence makes no more.
    const b = (await get(OWNER, '/api/mcc/brands/b-lg-mm')).data.brand;
    await put(OWNER, '/api/mcc/brands/b-lg-mm', { ...b, parentId: b.parentId, ownerId: b.ownerId ?? null, status: 'Archived' });
    const next = occ.find(x => x.id !== t)!;
    await post(OWNER, `/api/mcc/tasks/${next.id}/state`, { to: 'Done', evidence: 'Posted' });
    expect(((await get(OWNER, '/api/mcc/tasks')).data.tasks as Json[]).filter(x => x.title === 'Weekly sample post')).toHaveLength(2);
    void ownerId;
  });
});

describe('content and approvals', () => {
  it('AT04: approval binds to a version; an edit invalidates it and blocks scheduling until reapproved', async () => {
    const mgr = await addMember('content', 'Administrator', ['marketing']);
    const camp = await approvedCampaign(mgr.email);
    await post(mgr.email, `/api/mcc/campaigns/${camp}/stage`, { to: 'In progress' });
    const ch = await readyChannel(['b-lawgirl']);
    const co = (await post(mgr.email, '/api/mcc/content', { title: 'Sample post', campaignId: camp, brandId: 'b-lawgirl', ownerId: mgr.id })).data.id;
    const dl = await post(mgr.email, `/api/mcc/content/${co}/deliverables`, { channelId: ch });
    expect(dl.status).toBe(201);
    const del = async () => ((await get(mgr.email, `/api/mcc/content/${co}`)).data.deliverables as Json[])[0];
    let d = await del();
    expect((await post(mgr.email, `/api/mcc/deliverables/${d.id}/versions`, { copy: 'Version one copy', rev: d.rev })).status).toBe(200);
    d = await del();
    expect((await post(mgr.email, `/api/mcc/deliverables/${d.id}/action`, { action: 'request', kind: 'Final approval', rev: d.rev })).status).toBe(200);
    const ap = ((await get(OWNER, '/api/mcc/approvals')).data.approvals as Json[]).find(x => x.title === 'Sample post · LinkedIn')!;
    expect(ap.version.copy).toBe('Version one copy');
    expect((await post(mgr.email, `/api/mcc/approvals/${ap.id}/decide`, { decision: 'Approved' })).status).toBe(403);
    expect((await post(OWNER, `/api/mcc/approvals/${ap.id}/decide`, { decision: 'Approved' })).status).toBe(200);
    d = await del();
    expect(d.stage).toBe('Ready to schedule');
    expect(d.problems).toEqual([]);
    // A new version supersedes the approval and stops scheduling.
    await post(mgr.email, `/api/mcc/deliverables/${d.id}/versions`, { copy: 'Version two copy', rev: d.rev });
    d = await del();
    expect(d.stage).toBe('Draft copy');
    expect(d.approvals[0].decision).toBe('Superseded');
    const s = await post(mgr.email, `/api/mcc/deliverables/${d.id}/action`, { action: 'schedule', scheduledAt: `${addDays(today(), 3)}T10:00`, rev: d.rev });
    expect(s.status).toBe(409);
    // Reapprove version 2, then schedule, publish and verify.
    await post(mgr.email, `/api/mcc/deliverables/${d.id}/action`, { action: 'request', kind: 'Final approval', rev: d.rev });
    const ap2 = ((await get(OWNER, '/api/mcc/approvals')).data.approvals as Json[]).find(x => x.title === 'Sample post · LinkedIn' && x.versionNo === 2)!;
    await post(OWNER, `/api/mcc/approvals/${ap2.id}/decide`, { decision: 'Approved' });
    d = await del();
    expect((await post(mgr.email, `/api/mcc/deliverables/${d.id}/action`, { action: 'schedule', scheduledAt: `${addDays(today(), 3)}T10:00`, externalId: 'SP-123', rev: d.rev })).status).toBe(200);
    const cal = (await get(mgr.email, `/api/mcc/calendar?from=${today()}&to=${addDays(today(), 10)}`)).data.items as Json[];
    expect(cal.some(i => i.kind === 'Scheduled' && i.time === '10:00')).toBe(true);
    d = await del();
    expect((await post(mgr.email, `/api/mcc/deliverables/${d.id}/action`, { action: 'published', publishedUrl: 'https://social.example.test/post/1', rev: d.rev })).status).toBe(200);
    d = await del();
    expect((await post(mgr.email, `/api/mcc/deliverables/${d.id}/action`, { action: 'verify', rev: d.rev })).status).toBe(200);
    d = await del();
    expect(d.stage).toBe('Published – verified');
  });

  it('sensitive content needs a compliance review before final approval; scheduling checks the channel', async () => {
    const mgr = await addMember('sens', 'Administrator', ['marketing']);
    const camp = await approvedCampaign(mgr.email, { brandIds: ['b-kitchen'], sensitive: [] });
    const unverified = (await post(OWNER, '/api/mcc/channels', { platform: 'Facebook', accountName: 'Unverified sample', url: 'https://fb.example.test/unv', brandIds: ['b-kitchen'], status: 'Active' })).data.id;
    const co = (await post(mgr.email, '/api/mcc/content', { title: 'Claims post', campaignId: camp, brandId: 'b-kitchen', ownerId: mgr.id, sensitive: ['Legal claims'] })).data.id;
    await post(mgr.email, `/api/mcc/content/${co}/deliverables`, { channelId: unverified });
    let d = ((await get(mgr.email, `/api/mcc/content/${co}`)).data.deliverables as Json[])[0];
    await post(mgr.email, `/api/mcc/deliverables/${d.id}/versions`, { copy: 'Claim copy', rev: d.rev });
    d = ((await get(mgr.email, `/api/mcc/content/${co}`)).data.deliverables as Json[])[0];
    await post(mgr.email, `/api/mcc/deliverables/${d.id}/action`, { action: 'request', kind: 'Final approval', rev: d.rev });
    const ap = ((await get(OWNER, '/api/mcc/approvals')).data.approvals as Json[]).find(x => x.title === 'Claims post · Facebook')!;
    const r = await post(OWNER, `/api/mcc/approvals/${ap.id}/decide`, { decision: 'Approved' });
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(/compliance review/);
    d = ((await get(mgr.email, `/api/mcc/content/${co}`)).data.deliverables as Json[])[0];
    expect(d.problems.join(' ')).toMatch(/hasn’t been verified/);
    // Changes requested goes back to production with the note, and tells the owner.
    await post(OWNER, `/api/mcc/approvals/${ap.id}/decide`, { decision: 'Changes requested', comment: 'Soften the claim' });
    d = ((await get(mgr.email, `/api/mcc/content/${co}`)).data.deliverables as Json[])[0];
    expect(d.stage).toBe('Changes requested');
    expect(((await get(mgr.email, '/api/mcc/my-work')).data.notices as Json[]).some(n => n.kind === 'Changes requested')).toBe(true);
  });

  it('keeps legal content inside the campaign’s jurisdiction', async () => {
    const ownerId = await me(OWNER);
    const camp = (await post(OWNER, '/api/mcc/campaigns', proposal(ownerId, { brandIds: ['b-jdlaw-ab'], practiceArea: 'Property insurance' }))).data.id;
    const r = await post(OWNER, '/api/mcc/content', { title: 'Wrong province', campaignId: camp, brandId: 'b-jdlaw-on' });
    expect(r.status).toBe(400);
  });
});
