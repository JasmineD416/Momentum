import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { TRACKER_STATUSES } from '../../shared/constants';
import type { AppEnv, Member } from '../env';
import { isAdmin } from '../policy';
import { assertUpdated, audit, body, businessDate, dateStr, fail, newId, nowIso, optDate, rev, rowsToApi, text } from '../util';

/**
 * Team › Task trackers. Each person keeps their own list of tasks (date, brand, task, status, due date, notes).
 * Everyone's tracker is visible to the whole team so people can see what's being worked on, add tasks to a teammate's
 * tracker and help where needed. The Owner's tracker is private: only the Owner can see it or add to it.
 * A task can be changed or deleted by the person whose tracker it's on, the person who added it, or an administrator.
 */
export const trackers = new Hono<AppEnv>();

const input = z.object({
  taskDate: dateStr, brand: text(120), title: z.string().trim().min(1, 'is required').max(500),
  status: z.enum(TRACKER_STATUSES).default('Not started'), dueDate: optDate, notes: text(4000),
});

type Person = { id: string; role: string; active: number; removed_at: string | null };
/** A tracker is visible to its own person, and to everyone else unless it belongs to the Owner. */
const canSeeTracker = (m: Member, p: { id: string; role: string }) => p.id === m.id || p.role !== 'Owner';
const canChange = (m: Member, row: Record<string, unknown>) => row.member_id === m.id || row.added_by === m.id || isAdmin(m);

async function person(c: Context<AppEnv>, id: string) {
  const p = await c.env.DB.prepare('SELECT id, role, active, removed_at FROM members WHERE id = ?').bind(id).first<Person>();
  if (!p || !canSeeTracker(c.get('member'), p)) fail(404, 'Tracker not found.');
  return p!;
}
async function load(c: Context<AppEnv>, id: string) {
  const row = await c.env.DB.prepare('SELECT t.*, m.role AS member_role FROM personal_tasks t JOIN members m ON m.id = t.member_id WHERE t.id = ?').bind(id).first<Record<string, unknown>>();
  if (!row || !canSeeTracker(c.get('member'), { id: String(row.member_id), role: String(row.member_role) })) fail(404, 'Task not found.');
  if (!canChange(c.get('member'), row!)) fail(403, 'Only the person whose tracker this is, the person who added the task, or an administrator can change it.');
  return row!;
}

/** Everyone whose tracker you can see, with their open and recently completed counts. */
trackers.get('/', async c => {
  const m = c.get('member'), db = c.env.DB;
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  const { results } = await db.prepare(`SELECT m.id, m.name, m.code_name, m.title, m.role, m.active,
      (SELECT COUNT(*) FROM personal_tasks t WHERE t.member_id = m.id AND t.status = 'In progress') AS in_progress,
      (SELECT COUNT(*) FROM personal_tasks t WHERE t.member_id = m.id AND t.status = 'Not started') AS not_started,
      (SELECT COUNT(*) FROM personal_tasks t WHERE t.member_id = m.id AND t.status <> 'Completed' AND t.due_date <> '' AND t.due_date < ?) AS overdue,
      (SELECT COUNT(*) FROM personal_tasks t WHERE t.member_id = m.id AND t.status = 'Completed' AND t.completed_at >= ?) AS done_week,
      (SELECT MAX(t.updated_at) FROM personal_tasks t WHERE t.member_id = m.id) AS last_update
    FROM members m WHERE m.removed_at IS NULL AND (m.active = 1 OR m.id = ?)
    ORDER BY m.id <> ?, m.name COLLATE NOCASE`).bind(businessDate(), weekAgo, m.id, m.id).all<Record<string, unknown>>();
  return c.json({ people: rowsToApi(results.filter(p => canSeeTracker(m, { id: String(p.id), role: String(p.role) }))) });
});

/** One person's tracker. */
trackers.get('/:memberId', async c => {
  const m = c.get('member');
  const p = await person(c, c.req.param('memberId'));
  const { results } = await c.env.DB.prepare(`SELECT t.*, a.name AS added_by_name FROM personal_tasks t LEFT JOIN members a ON a.id = t.added_by
    WHERE t.member_id = ? ORDER BY t.status = 'Completed', t.status = 'Not started', t.task_date DESC, t.created_at DESC LIMIT 5000`).bind(p.id).all<Record<string, unknown>>();
  return c.json({ tasks: rowsToApi<Record<string, unknown>>(results).map((t, i) => ({ ...t, canChange: canChange(m, results[i]) })) });
});

/** Add a task to someone's tracker (your own, or a teammate's to assign work to them). */
trackers.post('/:memberId', async c => {
  const m = c.get('member');
  const p = await person(c, c.req.param('memberId'));
  if (p.id !== m.id && (!p.active || p.removed_at)) fail(400, 'This person’s access is switched off, so tasks can’t be added to their tracker.');
  const v = await body(c, input);
  const id = newId(), t = nowIso();
  await c.env.DB.prepare(`INSERT INTO personal_tasks (id, member_id, task_date, brand, title, status, due_date, notes, added_by, completed_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, p.id, v.taskDate, v.brand, v.title, v.status, v.dueDate, v.notes, m.id, v.status === 'Completed' ? t : null, t, t).run();
  await audit(c, p.id === m.id ? 'Added a task to own tracker' : 'Added a task to a teammate’s tracker', v.title);
  return c.json({ id }, 201);
});

trackers.patch('/task/:id', async c => {
  const v = await body(c, input.extend({ rev }));
  const row = await load(c, c.req.param('id'));
  const t = nowIso();
  const completedAt = v.status === 'Completed' ? ((row.completed_at as string | null) ?? t) : null;
  const r = await c.env.DB.prepare(`UPDATE personal_tasks SET task_date = ?, brand = ?, title = ?, status = ?, due_date = ?, notes = ?, completed_at = ?, updated_at = ?, rev = rev + 1
    WHERE id = ? AND rev = ?`).bind(v.taskDate, v.brand, v.title, v.status, v.dueDate, v.notes, completedAt, t, row.id, v.rev).run();
  assertUpdated(r, 'This task');
  await audit(c, v.status !== row.status ? `Moved a tracker task to ${v.status}` : 'Updated a tracker task', v.title);
  return c.json({ ok: true });
});

trackers.post('/task/:id/delete', async c => {
  const row = await load(c, c.req.param('id'));
  await c.env.DB.prepare('DELETE FROM personal_tasks WHERE id = ?').bind(row.id).run();
  await audit(c, 'Deleted a tracker task', String(row.title));
  return c.json({ ok: true });
});
