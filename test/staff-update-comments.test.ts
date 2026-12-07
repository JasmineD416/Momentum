import { env } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';

// Feedback and replies on staff updates. Made-up data only.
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
const put = (u: string, p: string, b: unknown) => call(u, 'PUT', p, b);
const del = (u: string, p: string) => call(u, 'DELETE', p, {});
let seq = 0;
async function addMember(prefix: string, role: 'Member' | 'Administrator', divisions: string[]) {
  const email = `suc-${prefix}-${++seq}@example.test`;
  const r = await post(OWNER, '/api/members', { name: `${prefix} ${seq}`, email, role, divisions });
  expect(r.status).toBe(201);
  return { id: r.data.id as string, email };
}
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const report = (extra: Json = {}) => ({ kind: 'daily', scope: 'general', date: today(), completed: 'Sample work', inProgress: '', blockers: '', decisions: 'Sample question for the owner?', nextPriorities: '', ...extra });
const alerts = async (u: string) => ((await get(u, '/api/attention')).data.alerts ?? (await get(u, '/api/attention')).data) as Json[];
const threadAlerts = async (u: string) => (await alerts(u)).filter(a => String(a.key).startsWith('report-thread:'));

beforeEach(async () => { await get(OWNER, '/api/me'); });

describe('feedback and replies on staff updates', () => {
  it('lets the reviewer answer a question, the author reply, and keeps the conversation when the update is edited', async () => {
    const staff = await addMember('staff', 'Member', ['marketing']);
    const other = await addMember('other', 'Member', ['marketing']);
    const id = (await put(staff.email, '/api/reports/mine', report())).data.id as string;
    // Nobody but the author can comment on a draft.
    expect((await post(OWNER, `/api/reports/${id}/comments`, { body: 'Too early' })).status).toBe(404);
    expect((await put(staff.email, '/api/reports/mine', report({ submit: true, rev: 1 }))).status).toBe(200);

    // The owner answers the decision question.
    expect((await post(OWNER, `/api/reports/${id}/comments`, { body: '', section: 'decisions' })).status).toBe(400);
    expect((await post(OWNER, `/api/reports/${id}/comments`, { body: 'Yes, go ahead.', section: 'nonsense' })).status).toBe(400);
    expect((await post(OWNER, `/api/reports/${id}/comments`, { body: 'Yes, go ahead.', section: 'decisions' })).status).toBe(201);
    // Other staff can't read or write on it.
    expect((await post(other.email, `/api/reports/${id}/comments`, { body: 'x' })).status).toBe(404);

    // The author sees it, with an Attention Centre alert until read.
    let mine = (await get(staff.email, `/api/reports/mine?kind=daily&scope=general&date=${today()}`)).data.report;
    expect(mine.comments).toHaveLength(1);
    expect(mine.comments[0]).toMatchObject({ section: 'decisions', body: 'Yes, go ahead.', mine: false });
    expect(mine.unread).toBe(1);
    expect(await threadAlerts(staff.email)).toHaveLength(1);
    expect((await post(staff.email, `/api/reports/${id}/read`)).status).toBe(200);
    expect(await threadAlerts(staff.email)).toHaveLength(0);

    // The author replies; the owner, who took part, is told.
    expect((await post(staff.email, `/api/reports/${id}/comments`, { body: 'Thanks. Should it go out Friday?' })).status).toBe(201);
    const ownerAlerts = await threadAlerts(OWNER);
    expect(ownerAlerts).toHaveLength(1);
    expect(ownerAlerts[0].link).toBe(`updates/${id}`);
    const team = (await get(OWNER, `/api/reports/team?kind=daily&scope=general&date=${today()}`)).data.team as Json[];
    expect(team.find(t => t.memberId === staff.id)!.report.comments).toHaveLength(2);

    // A review note joins the conversation; editing the update clears the review but keeps the conversation.
    mine = (await get(staff.email, `/api/reports/mine?kind=daily&scope=general&date=${today()}`)).data.report;
    expect((await post(OWNER, `/api/reports/${id}/review`, { note: 'Friday is fine.', rev: mine.rev })).status).toBe(200);
    mine = (await get(staff.email, `/api/reports/mine?kind=daily&scope=general&date=${today()}`)).data.report;
    expect((await put(staff.email, '/api/reports/mine', report({ completed: 'Sample work, edited', submit: true, rev: mine.rev }))).status).toBe(200);
    mine = (await get(staff.email, `/api/reports/mine?kind=daily&scope=general&date=${today()}`)).data.report;
    expect(mine.reviewedAt).toBeNull();
    expect(mine.comments.map((c: Json) => c.body)).toEqual(['Yes, go ahead.', 'Thanks. Should it go out Friday?', 'Friday is fine.']);

    // Only the writer can remove a comment.
    const ownersComment = mine.comments[0].id;
    expect((await del(staff.email, `/api/reports/${id}/comments/${ownersComment}`)).status).toBe(404);
    expect((await del(OWNER, `/api/reports/${id}/comments/${ownersComment}`)).status).toBe(200);
    expect((await get(staff.email, `/api/reports/${id}`)).data.report.comments).toHaveLength(2);
    // The downloaded recap includes the conversation.
    expect((await get(OWNER, `/api/reports/${id}/recap`)).data).toMatch(/FEEDBACK AND REPLIES[\s\S]*Friday is fine/);
  });

  it('lets an administrator give feedback on ordinary staff only', async () => {
    const staff = await addMember('st2', 'Member', ['marketing']);
    const admin = await addMember('adm', 'Administrator', ['marketing']);
    const admin2 = await addMember('adm2', 'Administrator', ['marketing']);
    const id = (await put(admin2.email, '/api/reports/mine', report({ submit: true }))).data.id as string;
    expect((await post(admin.email, `/api/reports/${id}/comments`, { body: 'x' })).status).toBe(404);
    const sid = (await put(staff.email, '/api/reports/mine', report({ submit: true }))).data.id as string;
    expect((await post(admin.email, `/api/reports/${sid}/comments`, { body: 'Good progress.' })).status).toBe(201);
  });
});
