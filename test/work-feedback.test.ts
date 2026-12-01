import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { env } from './env';

// Made-up people only.
const OWNER = 'owner@example.test';
const A = 'fb-ana@example.test';
const B = 'fb-ben@example.test';
type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
  const data = (res.headers.get('content-type') || '').includes('json') ? ((await res.json()) as Json) : ({} as Json);
  return { status: res.status, data };
}
const get = (u: string, p: string) => call(u, 'GET', p);
const post = (u: string, p: string, b: unknown = {}) => call(u, 'POST', p, b);
const patch = (u: string, p: string, b: unknown) => call(u, 'PATCH', p, b);
const ids: Record<string, string> = {};
const task = async (id: string) => ((await get(OWNER, '/api/tasks')).data.tasks as Json[]).find(t => t.id === id)!;
const payload = (t: Json, status: string) => ({ title: t.title, brand: t.brand, workType: t.workType, assigneeIds: t.assigneeIds, dueDate: t.dueDate, priority: t.priority,
  brief: t.brief, creativeLink: t.creativeLink, publishedLink: t.publishedLink, status, campaignId: t.campaignId, rev: t.rev });

beforeAll(async () => {
  await get(OWNER, '/api/me');
  for (const [email, name] of [[A, 'Ana Sample'], [B, 'Ben Sample']]) {
    const r = await post(OWNER, '/api/members', { name, email, role: 'Member', divisions: [] });
    expect(r.status).toBe(201);
    ids[email] = r.data.id;
  }
});

describe('Team workspace feedback', () => {
  it('lets an administrator send work back with feedback, and the assignee revise and resend it', async () => {
    const id = (await post(A, '/api/tasks', { title: 'Spring newsletter', status: 'In progress', assigneeIds: [ids[A]] })).data.id;
    let t = await task(id);
    expect((await patch(A, `/api/tasks/${id}`, payload(t, 'Ready for review'))).status).toBe(200);

    t = await task(id);
    // Only administrators send work back, and they must say what to change.
    expect((await post(B, `/api/tasks/${id}/revisions`, { body: 'Shorter please', rev: t.rev })).status).toBe(403);
    expect((await post(OWNER, `/api/tasks/${id}/revisions`, { body: '  ', rev: t.rev })).status).toBe(400);
    expect((await post(OWNER, `/api/tasks/${id}/revisions`, { body: 'Shorten the intro and fix the date in the header.', rev: t.rev - 1 })).status).toBe(409);
    expect((await post(OWNER, `/api/tasks/${id}/revisions`, { body: 'Shorten the intro and fix the date in the header.', rev: t.rev })).status).toBe(200);

    t = await task(id);
    expect(t).toMatchObject({ status: 'Needs revisions', revisionNote: 'Shorten the intro and fix the date in the header.', feedbackCount: 1 });

    // The assignee sees it in the Attention centre.
    const alerts = (await get(A, '/api/attention')).data.alerts as Json[];
    expect(alerts.find(a => a.kind === 'Revisions requested' && a.title === 'Spring newsletter')).toBeTruthy();

    // Anyone can add feedback; the assignee replies, then sends it for review again.
    expect((await post(A, `/api/tasks/${id}/feedback`, { body: 'Done, intro is half the length now.' })).status).toBe(201);
    expect((await post(B, `/api/tasks/${id}/feedback`, { body: '' })).status).toBe(400);
    expect((await patch(A, `/api/tasks/${id}`, payload(t, 'Ready for review'))).status).toBe(200);

    const thread = (await get(B, `/api/tasks/${id}/feedback`)).data.feedback as Json[];
    expect(thread.map(f => [f.kind, f.body])).toEqual([
      ['status', 'Ready for review'],
      ['revisions', 'Shorten the intro and fix the date in the header.'],
      ['comment', 'Done, intro is half the length now.'],
      ['status', 'Ready for review'],
    ]);
    expect(thread[2].memberName).toBe('Ana Sample');
    expect(((await get(A, '/api/attention')).data.alerts as Json[]).some(a => a.kind === 'Revisions requested')).toBe(false);
  });

  it('keeps Needs revisions an administrator decision, and clears an approval when work is sent back', async () => {
    const id = (await post(A, '/api/tasks', { title: 'Podcast cover', status: 'Ready for review', assigneeIds: [ids[A]] })).data.id;
    let t = await task(id);
    expect((await patch(A, `/api/tasks/${id}`, payload(t, 'Needs revisions'))).status).toBe(403);
    expect((await patch(OWNER, `/api/tasks/${id}`, payload(t, 'Approved'))).status).toBe(200);
    t = await task(id);
    expect(t.approvedBy).toBeTruthy();
    expect((await post(OWNER, `/api/tasks/${id}/revisions`, { body: 'Client wants a darker background.', rev: t.rev })).status).toBe(200);
    t = await task(id);
    expect(t).toMatchObject({ status: 'Needs revisions', approvedBy: null });
    expect((await get(OWNER, '/api/tasks/nope/feedback')).status).toBe(404);
  });

  it('kept existing work and assignees through the database change', async () => {
    const id = (await post(A, '/api/tasks', { title: 'Two people', status: 'Planned', assigneeIds: [ids[A], ids[B]] })).data.id;
    expect((await task(id)).assigneeIds).toEqual([ids[A], ids[B]]);
  });
});
