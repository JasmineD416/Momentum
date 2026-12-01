import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { env } from './env';

// Made-up people only.
const OWNER = 'owner@example.test';
const A = 'tt-ana@example.test';
const B = 'tt-ben@example.test';
const ADMIN = 'tt-ada@example.test';
type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
  const data = (res.headers.get('content-type') || '').includes('json') ? ((await res.json()) as Json) : ({} as Json);
  return { status: res.status, data };
}
const ids: Record<string, string> = {};
const task = (title: string, extra: Json = {}) => ({ taskDate: '2026-11-30', brand: 'CBPLA', title, status: 'Not started', ...extra });

beforeAll(async () => {
  ids[OWNER] = (await call(OWNER, 'GET', '/api/me')).data.member.id;
  for (const [email, name, role] of [[A, 'Ana Sample', 'Member'], [B, 'Ben Sample', 'Member'], [ADMIN, 'Ada Sample', 'Administrator']]) {
    const r = await call(OWNER, 'POST', '/api/members', { name, email, role, divisions: [] });
    expect(r.status).toBe(201);
    ids[email] = r.data.id;
  }
});

describe('Task trackers', () => {
  it('keeps the Owner’s tracker private and everyone else’s visible to the team', async () => {
    expect((await call(OWNER, 'POST', `/api/trackers/${ids[OWNER]}`, task('Review Q4 budget'))).status).toBe(201);
    expect((await call(A, 'POST', `/api/trackers/${ids[A]}`, task('Draft newsletter'))).status).toBe(201);

    const seenByAna = ((await call(A, 'GET', '/api/trackers')).data.people as Json[]).map(p => p.id);
    expect(seenByAna).toContain(ids[A]);
    expect(seenByAna).toContain(ids[B]);
    expect(seenByAna).not.toContain(ids[OWNER]);
    // Not even an administrator can open or add to the Owner's tracker.
    expect((await call(ADMIN, 'GET', `/api/trackers/${ids[OWNER]}`)).status).toBe(404);
    expect((await call(A, 'POST', `/api/trackers/${ids[OWNER]}`, task('Sneaky'))).status).toBe(404);
    expect(((await call(OWNER, 'GET', `/api/trackers/${ids[OWNER]}`)).data.tasks as Json[]).map(t => t.title)).toEqual(['Review Q4 budget']);

    // The Owner sees everyone, including themselves; teammates see Ana's tracker.
    expect(((await call(OWNER, 'GET', '/api/trackers')).data.people as Json[]).map(p => p.id)).toEqual(expect.arrayContaining([ids[OWNER], ids[A], ids[B]]));
    const anas = (await call(B, 'GET', `/api/trackers/${ids[A]}`)).data.tasks as Json[];
    expect(anas).toMatchObject([{ title: 'Draft newsletter', brand: 'CBPLA', status: 'Not started', canChange: false }]);
  });

  it('lets a teammate assign a task, alerts the person, and limits who can change it', async () => {
    const id = (await call(B, 'POST', `/api/trackers/${ids[A]}`, task('Post event photos', { dueDate: '2026-12-20', notes: 'Use the Box folder' }))).data.id;
    let t = ((await call(A, 'GET', `/api/trackers/${ids[A]}`)).data.tasks as Json[]).find(x => x.id === id)!;
    expect(t).toMatchObject({ addedByName: 'Ben Sample', canChange: true });

    const alert = ((await call(A, 'GET', '/api/attention')).data.alerts as Json[]).find(a => a.kind === 'New task for you' && a.title === 'Post event photos');
    expect(alert?.detail).toBe('Added to your tracker by Ben Sample');

    // Ana's own task can't be changed by Ben; an administrator can.
    const own = ((await call(A, 'GET', `/api/trackers/${ids[A]}`)).data.tasks as Json[]).find(x => x.title === 'Draft newsletter')!;
    expect((await call(B, 'PATCH', `/api/trackers/task/${own.id}`, { ...task('Draft newsletter'), status: 'Completed', rev: own.rev })).status).toBe(403);
    expect((await call(ADMIN, 'PATCH', `/api/trackers/task/${own.id}`, { ...task('Draft newsletter'), status: 'In progress', rev: own.rev })).status).toBe(200);

    // Ana starts the assigned task; the "new task" alert goes away and a stale save is refused.
    expect((await call(A, 'PATCH', `/api/trackers/task/${id}`, { ...task('Post event photos'), status: 'In progress', rev: t.rev })).status).toBe(200);
    expect((await call(A, 'PATCH', `/api/trackers/task/${id}`, { ...task('Post event photos'), status: 'Completed', rev: t.rev })).status).toBe(409);
    expect(((await call(A, 'GET', '/api/attention')).data.alerts as Json[]).some(a => a.kind === 'New task for you')).toBe(false);
    t = ((await call(A, 'GET', `/api/trackers/${ids[A]}`)).data.tasks as Json[]).find(x => x.id === id)!;
    expect((await call(A, 'PATCH', `/api/trackers/task/${id}`, { ...task('Post event photos'), status: 'Completed', rev: t.rev })).status).toBe(200);
    t = ((await call(A, 'GET', `/api/trackers/${ids[A]}`)).data.tasks as Json[]).find(x => x.id === id)!;
    expect(t.completedAt).toBeTruthy();

    const ana = ((await call(B, 'GET', '/api/trackers')).data.people as Json[]).find(p => p.id === ids[A])!;
    expect(ana).toMatchObject({ inProgress: 1, notStarted: 0, doneWeek: 1 });

    // Ben added it, so Ben can delete it; nobody else outside the rules can.
    expect((await call(B, 'POST', `/api/trackers/task/${own.id}/delete`)).status).toBe(403);
    expect((await call(B, 'POST', `/api/trackers/task/${id}/delete`)).status).toBe(200);
  });

  it('checks the task details', async () => {
    expect((await call(A, 'POST', `/api/trackers/${ids[A]}`, task(''))).status).toBe(400);
    expect((await call(A, 'POST', `/api/trackers/${ids[A]}`, task('Bad status', { status: 'Done' }))).status).toBe(400);
    expect((await call(A, 'POST', `/api/trackers/${ids[A]}`, task('No date', { taskDate: '' }))).status).toBe(400);
    expect((await call(A, 'GET', '/api/trackers/nobody')).status).toBe(404);
  });
});
