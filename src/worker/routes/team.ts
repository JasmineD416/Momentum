import { holidaysBetween, JURISDICTIONS, usHolidaysBetween, whereText } from '../../shared/holidays';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { ADMIN_TASK_STATUSES, BRANDS, DONE_TASK_STATUSES, PRIORITIES, TASK_STATUSES, WORK_TYPES } from '../../shared/constants';
import type { AppEnv, Member } from '../env';
import { checkStaff, hasDivision, hasFirm, isAdmin } from '../policy';
import { assertUpdated, audit, body, businessDate, dateStr, fail, httpsUrl, newId, nowIso, optDate, rev, rowsToApi, text } from '../util';

/** Team workspace (general team work and content, open to every active staff member) and the shared team calendar. */
export const team = new Hono<AppEnv>();

/* ---------------- Team work ---------------- */
const taskInput = z.object({
  title: z.string().trim().min(1, 'is required').max(200), brand: z.union([z.enum(BRANDS), z.literal('')]).default(''),
  workType: z.union([z.enum(WORK_TYPES), z.literal('')]).default(''),
  // Everyone the work is assigned to. A single assigneeId (the older form) is still accepted.
  assigneeIds: z.array(z.string().min(1)).max(25, 'can list up to 25 people').optional(), assigneeId: z.string().min(1).nullable().optional(),
  dueDate: optDate, priority: z.enum(PRIORITIES).default('Normal'), brief: text(4000), creativeLink: httpsUrl, publishedLink: httpsUrl,
  status: z.enum(TASK_STATUSES), campaignId: z.string().min(1).nullable().default(null),
});
type TaskInput = z.infer<typeof taskInput>;

/** The people a save assigns, in the order chosen, without repeats. */
const assigneesOf = (v: TaskInput) => [...new Set(v.assigneeIds ?? (v.assigneeId ? [v.assigneeId] : []))];

/**
 * `people` is who the save assigns; `already` is who was on the item before. Newly added people must be active staff;
 * someone already assigned whose access was later switched off can stay (or be removed) without blocking the save.
 */
async function checkTask(c: Context<AppEnv>, v: TaskInput, people: string[], from: string | null, fromCampaign: string | null = null, already: string[] = []) {
  const m = c.get('member');
  // Approval and publishing are administrator decisions, and only administrators can take a task back out of them.
  if (!isAdmin(m) && v.status !== from && (ADMIN_TASK_STATUSES.includes(v.status) || (from && ADMIN_TASK_STATUSES.includes(from))))
    fail(403, 'Only an administrator can approve or publish work, or change work that’s already approved or published.');
  // Sending work back for revisions is the reviewer's call; the people assigned can move it on again once revised.
  if (!isAdmin(m) && v.status === 'Needs revisions' && from !== 'Needs revisions') fail(403, 'Only an administrator can send work back for revisions.');
  if (v.status === 'Published' && !v.publishedLink) fail(400, 'Add the published link.');
  for (const id of people) if (!already.includes(id)) await checkStaff(c.env.DB, id, null, 'assignee');
  if (v.campaignId && v.campaignId !== fromCampaign) {
    if (!hasDivision(m, 'marketing')) fail(403, 'Linking work to a campaign needs Marketing access.');
    if (!(await c.env.DB.prepare('SELECT 1 FROM campaigns WHERE id = ?').bind(v.campaignId).first())) fail(400, 'Choose an existing campaign.');
  }
}

team.get('/tasks', async c => {
  const m = c.get('member');
  const db = c.env.DB;
  const [{ results }, { results: people }] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT t.*, ap.name AS approved_by_name, ca.name AS campaign_name,
      (SELECT COUNT(*) FROM task_feedback f WHERE f.task_id = t.id AND f.kind <> 'status') AS feedback_count,
      (SELECT f.body FROM task_feedback f WHERE f.task_id = t.id AND f.kind = 'revisions' ORDER BY f.created_at DESC, f.rowid DESC LIMIT 1) AS revision_note
      FROM tasks t
      LEFT JOIN members ap ON ap.id = t.approved_by LEFT JOIN campaigns ca ON ca.id = t.campaign_id
      ORDER BY t.status IN ('Published', 'Completed'), t.due_date = '', t.due_date, t.created_at LIMIT 5000`),
    db.prepare('SELECT ta.task_id, m.id, m.name FROM task_assignees ta JOIN members m ON m.id = ta.member_id ORDER BY ta.task_id, ta.position, m.name'),
  ]);
  const byTask = new Map<string, { id: string; name: string }[]>();
  for (const p of people) {
    const list = byTask.get(String(p.task_id)) ?? [];
    list.push({ id: String(p.id), name: String(p.name) });
    byTask.set(String(p.task_id), list);
  }
  // Campaign names are Marketing information.
  const marketing = hasDivision(m, 'marketing');
  const tasks = rowsToApi<Record<string, unknown>>(results.map(r => (marketing ? r : { ...r, campaign_id: null, campaign_name: null }))).map(t => {
    const assignees = byTask.get(String(t.id)) ?? [];
    const { assigneeId: _first, ...rest } = t;
    return { ...rest, assignees, assigneeIds: assignees.map(a => a.id) };
  });
  return c.json({ tasks });
});

team.post('/tasks', async c => {
  const v = await body(c, taskInput);
  const people = assigneesOf(v);
  await checkTask(c, v, people, null);
  const id = newId(), t = nowIso(), me = c.get('member').id, db = c.env.DB;
  const approved = ADMIN_TASK_STATUSES.includes(v.status);
  // tasks.assignee_id keeps the first person for older readers; task_assignees is the full list.
  await db.batch([
    db.prepare(`INSERT INTO tasks (id, title, brand, work_type, assignee_id, due_date, priority, brief, creative_link, published_link, status, campaign_id, approved_by, approved_at, completed_at, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, v.title, v.brand, v.workType, people[0] ?? null, v.dueDate, v.priority, v.brief, v.creativeLink, v.publishedLink, v.status, v.campaignId,
        approved ? me : null, approved ? t : null, DONE_TASK_STATUSES.includes(v.status) ? t : null, me, t, t),
    ...people.map((mid, i) => db.prepare('INSERT INTO task_assignees (task_id, member_id, position) VALUES (?, ?, ?)').bind(id, mid, i)),
  ]);
  await audit(c, 'Added team work', v.title);
  return c.json({ id }, 201);
});

team.patch('/tasks/:id', async c => {
  const v = await body(c, taskInput.extend({ rev }));
  const m = c.get('member'), id = c.req.param('id'), db = c.env.DB;
  const cur = await db.prepare('SELECT status, campaign_id, approved_by, approved_at, completed_at FROM tasks WHERE id = ?').bind(id).first<Record<string, string | null>>();
  if (!cur) fail(404, 'Work item not found.');
  // Staff without Marketing access can't see the campaign link, so keep it as it was.
  if (!hasDivision(m, 'marketing')) v.campaignId = cur!.campaign_id;
  const already = (await db.prepare('SELECT member_id FROM task_assignees WHERE task_id = ? ORDER BY position').bind(id).all<{ member_id: string }>()).results.map(x => x.member_id);
  // A save that leaves the assignees out altogether keeps the ones already there.
  const people = v.assigneeIds === undefined && v.assigneeId === undefined ? already : assigneesOf(v);
  await checkTask(c, v, people, cur!.status, cur!.campaign_id, already);
  const t = nowIso();
  const approving = v.status === 'Approved' && cur!.status !== 'Approved';
  const approvedBy = approving ? m.id : ADMIN_TASK_STATUSES.includes(v.status) ? cur!.approved_by : null;
  const approvedAt = approving ? t : ADMIN_TASK_STATUSES.includes(v.status) ? cur!.approved_at : null;
  const completedAt = DONE_TASK_STATUSES.includes(v.status) ? (cur!.completed_at ?? t) : null;
  // One transaction. The assignee list is only replaced when this save's update went through
  // (the row now carries this save's rev and timestamp), so a refused stale save changes nobody's assignment.
  const mine = '(SELECT 1 FROM tasks WHERE id = ? AND rev = ? AND updated_at = ?)';
  const [r] = await db.batch([
    db.prepare(`UPDATE tasks SET title = ?, brand = ?, work_type = ?, assignee_id = ?, due_date = ?, priority = ?, brief = ?, creative_link = ?, published_link = ?, status = ?, campaign_id = ?,
      approved_by = ?, approved_at = ?, completed_at = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
      .bind(v.title, v.brand, v.workType, people[0] ?? null, v.dueDate, v.priority, v.brief, v.creativeLink, v.publishedLink, v.status, v.campaignId, approvedBy ?? null, approvedAt ?? null, completedAt, t, id, v.rev),
    db.prepare(`DELETE FROM task_assignees WHERE task_id = ? AND EXISTS ${mine}`).bind(id, id, v.rev + 1, t),
    ...people.map((mid, i) => db.prepare(`INSERT INTO task_assignees (task_id, member_id, position) SELECT ?, ?, ? WHERE EXISTS ${mine}`).bind(id, mid, i, id, v.rev + 1, t)),
    // The feedback thread records each move, so everyone can see when work was sent for review, approved, and so on.
    ...(v.status !== cur!.status ? [db.prepare(`INSERT INTO task_feedback (id, task_id, member_id, kind, body, created_at) SELECT ?, ?, ?, 'status', ?, ? WHERE EXISTS ${mine}`)
      .bind(newId(), id, m.id, v.status, t, id, v.rev + 1, t)] : []),
  ]);
  assertUpdated(r, 'This work item');
  await audit(c, v.status !== cur!.status ? `Moved work to ${v.status}` : 'Updated team work', v.title);
  return c.json({ ok: true });
});

/* ---------------- Feedback and revisions ---------------- */
// Everyone with Team workspace access can read the feedback on a work item and add to it.
const feedbackText = z.object({ body: z.string().trim().min(1, 'is required').max(4000) });

team.get('/tasks/:id/feedback', async c => {
  const id = c.req.param('id'), db = c.env.DB;
  if (!(await db.prepare('SELECT 1 FROM tasks WHERE id = ?').bind(id).first())) fail(404, 'Work item not found.');
  const { results } = await db.prepare(`SELECT f.id, f.kind, f.body, f.created_at, f.member_id, m.name AS member_name FROM task_feedback f
    LEFT JOIN members m ON m.id = f.member_id WHERE f.task_id = ? ORDER BY f.created_at, f.rowid`).bind(id).all();
  return c.json({ feedback: rowsToApi(results) });
});

team.post('/tasks/:id/feedback', async c => {
  const v = await body(c, feedbackText);
  const id = c.req.param('id'), db = c.env.DB;
  const task = await db.prepare('SELECT title FROM tasks WHERE id = ?').bind(id).first<{ title: string }>();
  if (!task) fail(404, 'Work item not found.');
  const fid = newId();
  await db.prepare("INSERT INTO task_feedback (id, task_id, member_id, kind, body, created_at) VALUES (?, ?, ?, 'comment', ?, ?)").bind(fid, id, c.get('member').id, v.body, nowIso()).run();
  await audit(c, 'Added feedback on team work', task!.title);
  return c.json({ id: fid }, 201);
});

/** An administrator sends work back to the people assigned, saying what needs to change. Any approval is cleared. */
team.post('/tasks/:id/revisions', async c => {
  const m = c.get('member');
  if (!isAdmin(m)) fail(403, 'Only an administrator can send work back for revisions.');
  const v = await body(c, feedbackText.extend({ rev }));
  const id = c.req.param('id'), db = c.env.DB;
  const task = await db.prepare('SELECT title, status FROM tasks WHERE id = ?').bind(id).first<{ title: string; status: string }>();
  if (!task) fail(404, 'Work item not found.');
  if (DONE_TASK_STATUSES.includes(task!.status)) fail(400, 'This work is already published or completed. Change its status first if it needs more work.');
  const t = nowIso();
  const mine = '(SELECT 1 FROM tasks WHERE id = ? AND rev = ? AND updated_at = ?)';
  const [r] = await db.batch([
    db.prepare("UPDATE tasks SET status = 'Needs revisions', approved_by = NULL, approved_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?").bind(t, id, v.rev),
    db.prepare(`INSERT INTO task_feedback (id, task_id, member_id, kind, body, created_at) SELECT ?, ?, ?, 'revisions', ?, ? WHERE EXISTS ${mine}`).bind(newId(), id, m.id, v.body, t, id, v.rev + 1, t),
  ]);
  assertUpdated(r, 'This work item');
  await audit(c, 'Sent work back for revisions', task!.title);
  return c.json({ ok: true });
});

/* ---------------- Team calendar ---------------- */
// Combines entries people add, campaign dates, work deadlines and marketing follow-ups. JD&Co staff always see PNC meetings;
// other PNC dates are opt-in.
team.get('/calendar', async c => {
  const m = c.get('member'), db = c.env.DB;
  const month = c.req.query('month') || '';
  if (!/^\d{4}-\d{2}$/.test(month)) fail(400, 'month must be YYYY-MM.');
  const includeFirm = c.req.query('includeFirm') === '1';
  if (includeFirm && !hasFirm(m)) fail(403, 'Firm dates need JD&Co Law Firm access.');
  const from = `${month}-01`, to = `${month}-31`;
  type Item = { date: string; kind: string; title: string; detail: string; link: string; category: string; entryId?: string };
  const items: Item[] = [];
  // Statutory holidays across Canada, calculated for the month.
  for (const h of holidaysBetween(from, to))
    items.push({ date: h.date, kind: 'Canada', category: 'Statutory holiday', title: h.where.length === JURISDICTIONS.length ? h.name : `${h.name} (${whereText(h.where)})`,
      detail: `Statutory holiday: ${h.where.length === JURISDICTIONS.length ? 'federal and every province and territory' : h.where.join(', ')}. If it falls on a weekend, the day off may move.`, link: '' });
  // United States federal holidays.
  for (const h of usHolidaysBetween(from, to))
    items.push({ date: h.date, kind: 'US', category: 'US holiday', title: h.name, detail: 'US federal holiday. On a weekend, the federal day off is the Friday before or the Monday after.', link: '' });
  // Entries people added, one item per day they cover.
  const { results: entries } = await db.prepare(`SELECT e.*, w.name AS member_name, cb.name AS created_by_name FROM calendar_entries e LEFT JOIN members w ON w.id = e.member_id
    LEFT JOIN members cb ON cb.id = e.created_by WHERE e.start_date <= ? AND e.end_date >= ? ORDER BY e.start_time = '', e.start_time, e.title`).bind(to, from).all<Record<string, string>>();
  for (const e of entries) {
    if (!canSeeEntry(m, e.category)) continue;
    for (let d = e.start_date < from ? from : e.start_date; d <= e.end_date && d <= to; d = nextDay(d))
      items.push({ date: d, kind: e.category, category: e.category, entryId: e.id, link: '',
        title: `${e.start_time && d === e.start_date ? `${e.start_time} ` : ''}${e.category === 'Staff off work' && e.member_name ? `${e.member_name}: ` : ''}${e.title}`,
        detail: [e.start_date !== e.end_date ? `${e.start_date} to ${e.end_date}` : '', e.notes].filter(Boolean).join(' · ') });
  }
  const { results: tasks } = await db.prepare(`SELECT t.id, t.title, t.due_date, t.status,
      (SELECT group_concat(name, ', ') FROM (SELECT m.name FROM task_assignees ta JOIN members m ON m.id = ta.member_id WHERE ta.task_id = t.id ORDER BY ta.position, m.name)) AS assignees
    FROM tasks t WHERE t.due_date BETWEEN ? AND ?`).bind(from, to).all<Record<string, string>>();
  for (const t of tasks) items.push({ date: t.due_date, kind: 'Work', category: 'Work', title: t.title, detail: [t.status, t.assignees].filter(Boolean).join(' · '), link: 'team' });
  if (hasDivision(m, 'marketing')) {
    const [camps, contacts, opps] = await db.batch<Record<string, string>>([
      db.prepare('SELECT id, name, start_date, end_date, status FROM campaigns WHERE (start_date BETWEEN ?1 AND ?2) OR (end_date BETWEEN ?1 AND ?2)').bind(from, to),
      db.prepare("SELECT id, name, next_action, follow_up FROM mk_contacts WHERE status = 'Active' AND follow_up BETWEEN ? AND ?").bind(from, to),
      db.prepare("SELECT id, title, next_action, follow_up FROM mk_opportunities WHERE stage NOT IN ('Won', 'Lost') AND follow_up BETWEEN ? AND ?").bind(from, to),
    ]);
    for (const x of camps.results) {
      if (x.start_date >= from && x.start_date <= to) items.push({ date: x.start_date, kind: 'Campaign starts', category: 'Marketing', title: x.name, detail: x.status, link: `campaign/${x.id}` });
      if (x.end_date >= from && x.end_date <= to) items.push({ date: x.end_date, kind: 'Campaign ends', category: 'Marketing', title: x.name, detail: x.status, link: `campaign/${x.id}` });
    }
    for (const x of contacts.results) items.push({ date: x.follow_up, kind: 'Follow-up', category: 'Marketing', title: x.name, detail: x.next_action, link: 'follow-ups' });
    for (const x of opps.results) items.push({ date: x.follow_up, kind: 'Follow-up', category: 'Marketing', title: x.title, detail: x.next_action, link: 'follow-ups' });
  }
  // Meetings booked with potential new clients, from the PNC's meeting date.
  if (hasFirm(m)) {
    const { results: meets } = await db.prepare("SELECT id, name, status, json_extract(data, '$.meetingDate') AS meeting_date, COALESCE(json_extract(data, '$.meetingTime'), '') AS meeting_time FROM pncs WHERE json_extract(data, '$.meetingDate') BETWEEN ? AND ?")
      .bind(from, to).all<Record<string, string>>();
    for (const p of meets) items.push({ date: p.meeting_date, kind: 'PNC meeting', category: 'PNC meeting', title: `${p.meeting_time ? `${p.meeting_time} ` : ''}${p.name}`, detail: p.status, link: `pnc/${p.id}` });
  }
  if (includeFirm) {
    const { results: pncs } = await db.prepare("SELECT id, name, follow_up, next_action, data FROM pncs WHERE status NOT IN ('Retained', 'Referred', 'Not retained', 'Closed')").all<Record<string, string>>();
    for (const p of pncs) {
      if (p.follow_up >= from && p.follow_up <= to) items.push({ date: p.follow_up, kind: 'PNC follow-up', category: 'Firm', title: p.name, detail: p.next_action, link: `pnc/${p.id}` });
      const d = JSON.parse(p.data || '{}') as Record<string, string>;
      for (const [k, label] of [['limitationDate', 'Limitation date'], ['noticeDate', 'Notice date']] as const)
        if (d[k] && d[k] >= from && d[k] <= to) items.push({ date: d[k], kind: label, category: 'Urgent legal reminder', title: p.name, detail: 'Entered by staff; verify before relying on it', link: `pnc/${p.id}` });
    }
  }
  items.sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));
  return c.json({ month, items, canAdd: ENTRY_CATEGORIES.filter(k => canWriteEntry(m, k, null)) });
});

/* ---------------- Calendar entries people add ---------------- */

export const ENTRY_CATEGORIES = ['Marketing', 'Firm announcement', 'Staff off work', 'Urgent legal reminder', 'PNC meeting', 'General'] as const;
type EntryCategory = (typeof ENTRY_CATEGORIES)[number];
const nextDay = (d: string) => new Date(Date.parse(d + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
/** Urgent legal reminders and PNC meetings are for JD&Co staff only; everything else is open to all staff. */
const FIRM_ONLY = ['Urgent legal reminder', 'PNC meeting'];
const canSeeEntry = (m: Member, category: string) => !FIRM_ONLY.includes(category) || hasFirm(m);
/**
 * Who may add or change an entry: Marketing staff for Marketing; administrators for firm announcements; anyone for their own
 * time off (administrators for anyone's); JD&Co staff for urgent legal reminders; anyone for General. Administrators may edit any
 * entry they can see, and everyone may edit their own.
 */
function canWriteEntry(m: Member, category: string, who: string | null) {
  switch (category as EntryCategory) {
    case 'Marketing': return hasDivision(m, 'marketing') || isAdmin(m);
    case 'Firm announcement': return isAdmin(m);
    case 'Staff off work': return isAdmin(m) || !who || who === m.id;
    case 'Urgent legal reminder': case 'PNC meeting': return hasFirm(m);
    case 'General': return true;
  }
  return false;
}
const timeStr = z.union([z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be a time like 09:30'), z.literal('')]).default('');
const entryIn = z.object({
  category: z.enum(ENTRY_CATEGORIES), title: z.string().trim().min(1, 'is required').max(200), startDate: dateStr, endDate: optDate, startTime: timeStr,
  notes: text(2000), memberId: z.string().min(1).nullable().default(null),
});

async function checkEntry(c: Context<AppEnv>, v: z.infer<typeof entryIn>) {
  const m = c.get('member');
  const end = v.endDate || v.startDate;
  if (end < v.startDate) fail(400, 'The end date is before the start date.');
  if (Date.parse(end) - Date.parse(v.startDate) > 366 * 86400000) fail(400, 'An entry can cover at most a year.');
  let who: string | null = null;
  if (v.category === 'Staff off work') {
    who = v.memberId ?? m.id;
    if (!(await c.env.DB.prepare('SELECT 1 FROM members WHERE id = ? AND active = 1').bind(who).first())) fail(400, 'Choose an active staff member.');
  }
  if (!canWriteEntry(m, v.category, who)) fail(403, v.category === 'Firm announcement' ? 'Only administrators can add firm announcements.'
    : FIRM_ONLY.includes(v.category) ? `${v.category === 'PNC meeting' ? 'PNC meetings' : 'Urgent legal reminders'} need JD&Co Law Firm access.`
    : v.category === 'Marketing' ? 'Marketing entries need Marketing access.' : 'Only administrators can record time off for someone else.');
  return { end, who };
}

async function loadEntry(c: Context<AppEnv>, id: string) {
  const m = c.get('member');
  const e = await c.env.DB.prepare('SELECT e.*, w.name AS member_name, cb.name AS created_by_name, ub.name AS updated_by_name FROM calendar_entries e LEFT JOIN members w ON w.id = e.member_id LEFT JOIN members cb ON cb.id = e.created_by LEFT JOIN members ub ON ub.id = e.updated_by WHERE e.id = ?')
    .bind(id).first<Record<string, unknown>>();
  if (!e || !canSeeEntry(m, String(e.category))) fail(404, 'Calendar entry not found.');
  const canEdit = (e!.created_by === m.id || isAdmin(m)) && canWriteEntry(m, String(e!.category), (e!.member_id as string) ?? null);
  return { e: e!, canEdit };
}

team.get('/calendar/entries/:id', async c => {
  const { e, canEdit } = await loadEntry(c, c.req.param('id'));
  return c.json({ entry: { ...rowsToApi([e])[0], canEdit } });
});

team.post('/calendar/entries', async c => {
  const m = c.get('member'), db = c.env.DB;
  const v = await body(c, entryIn);
  const { end, who } = await checkEntry(c, v);
  const id = newId(), t = nowIso();
  await db.prepare(`INSERT INTO calendar_entries (id, category, title, start_date, end_date, start_time, notes, member_id, created_by, created_at, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, v.category, v.title, v.startDate, end, v.startTime, v.notes, who, m.id, t, m.id, t).run();
  await audit(c, 'Added calendar entry', `${v.category}: ${v.title} (${v.startDate})`, FIRM_ONLY.includes(v.category) ? 'firm' : 'general');
  return c.json({ id }, 201);
});

team.put('/calendar/entries/:id', async c => {
  const m = c.get('member');
  const { e, canEdit } = await loadEntry(c, c.req.param('id'));
  if (!canEdit) fail(403, 'Only the person who added this entry, or an administrator, can change it.');
  const v = await body(c, entryIn.extend({ rev }));
  const { end, who } = await checkEntry(c, v);
  const r = await c.env.DB.prepare(`UPDATE calendar_entries SET category = ?, title = ?, start_date = ?, end_date = ?, start_time = ?, notes = ?, member_id = ?, updated_by = ?, updated_at = ?, rev = rev + 1
    WHERE id = ? AND rev = ?`).bind(v.category, v.title, v.startDate, end, v.startTime, v.notes, who, m.id, nowIso(), e.id, v.rev).run();
  assertUpdated(r, 'This calendar entry');
  await audit(c, 'Changed calendar entry', `${v.category}: ${v.title} (${v.startDate})`, FIRM_ONLY.includes(v.category) || FIRM_ONLY.includes(String(e.category)) ? 'firm' : 'general');
  return c.json({ ok: true });
});

team.delete('/calendar/entries/:id', async c => {
  const { e, canEdit } = await loadEntry(c, c.req.param('id'));
  if (!canEdit) fail(403, 'Only the person who added this entry, or an administrator, can remove it.');
  await c.env.DB.prepare('DELETE FROM calendar_entries WHERE id = ?').bind(e.id).run();
  await audit(c, 'Removed calendar entry', `${e.category}: ${e.title} (${e.start_date})`, FIRM_ONLY.includes(String(e.category)) ? 'firm' : 'general');
  return c.json({ ok: true });
});

/** Urgent legal reminders from today to two days ahead, for the Attention Centre of JD&Co staff. */
export async function urgentLegalReminders(db: D1Database, m: Member) {
  if (!hasFirm(m)) return [];
  const d = businessDate(), soon = new Date(Date.parse(d + 'T00:00:00Z') + 2 * 86400000).toISOString().slice(0, 10);
  const { results } = await db.prepare("SELECT id, title, start_date, end_date, start_time, updated_at FROM calendar_entries WHERE category = 'Urgent legal reminder' AND start_date <= ? AND end_date >= ?").bind(soon, d).all<Record<string, string>>();
  return results;
}
