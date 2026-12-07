import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { REPORT_FIELDS, REPORT_KINDS, REPORT_SCOPES } from '../../shared/constants';
import { periodBounds, reportPeriod } from '../../shared/time';
import type { AppEnv, Member } from '../env';
import { hasDivision, hasFirm, isAdmin, isOwner } from '../policy';
import { assertUpdated, audit, body, businessDate, dateStr, fail, memberFromRow, newId, nowIso, rev, text, toApi } from '../util';

/**
 * Daily and weekly staff updates. Each person writes only their own. Draft text is private to its author; administrators
 * review submitted reports within their permissions and see only the status of other people's drafts.
 */
export const reports = new Hono<AppEnv>();

type Kind = (typeof REPORT_KINDS)[number];
type Scope = (typeof REPORT_SCOPES)[number];

function periodQuery(c: Context<AppEnv>) {
  const kind = c.req.query('kind') as Kind, scope = (c.req.query('scope') || 'general') as Scope;
  if (!REPORT_KINDS.includes(kind)) fail(400, 'kind must be daily or weekly.');
  if (!REPORT_SCOPES.includes(scope)) fail(400, 'scope must be general or firm.');
  const date = c.req.query('date') || businessDate();
  if (!dateStr.safeParse(date).success) fail(400, 'date must be YYYY-MM-DD.');
  return { kind, scope, date, period: reportPeriod(kind, date) };
}
/** Firm reports are separate and need JD&Co access. */
function requireScope(m: Member, scope: Scope) {
  if (scope === 'firm' && !hasFirm(m)) fail(403, 'Firm reports need JD&Co Law Firm access.');
}

/** Owner reviews everyone; an administrator reviews ordinary Members, and firm reports only with JD&Co access. Nobody reviews their own. */
export const canReview = (actor: Member, author: { id: string; role: string }, scope: string) =>
  isAdmin(actor) && actor.id !== author.id && (scope !== 'firm' || hasFirm(actor)) && (isOwner(actor) || author.role === 'Member');

const out = (r: Record<string, unknown>) => ({ ...toApi(r), counters: JSON.parse(String(r.counters || '{}')) });

/* ---------------- Feedback and replies ---------------- */

const SECTIONS = REPORT_FIELDS.map(([k]) => k) as string[];
type Comment = { id: string; reportId: string; memberId: string; memberName: string; section: string; body: string; createdAt: string; mine: boolean };
/** The conversations on these reports, with how many comments from others this person hasn't read. */
async function threads(db: D1Database, me: Member, ids: string[]) {
  const map = new Map<string, { comments: Comment[]; unread: number }>();
  for (const id of ids) map.set(id, { comments: [], unread: 0 });
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400), qs = chunk.map(() => '?').join(',');
    const { results } = await db.prepare(`SELECT c.*, m.name AS member_name FROM staff_report_comments c JOIN members m ON m.id = c.member_id WHERE c.report_id IN (${qs}) ORDER BY c.created_at`).bind(...chunk).all<Record<string, unknown>>();
    const { results: reads } = await db.prepare(`SELECT report_id, read_at FROM staff_report_reads WHERE member_id = ? AND report_id IN (${qs})`).bind(me.id, ...chunk).all<Record<string, string>>();
    for (const c of results) {
      const t = map.get(String(c.report_id))!;
      const mine = c.member_id === me.id;
      t.comments.push({ id: String(c.id), reportId: String(c.report_id), memberId: String(c.member_id), memberName: String(c.member_name), section: String(c.section), body: String(c.body), createdAt: String(c.created_at), mine });
      const read = reads.find(r => r.report_id === c.report_id)?.read_at ?? '';
      if (!mine && String(c.created_at) > read) t.unread++;
    }
  }
  return map;
}
const withThread = (r: Record<string, unknown>, t?: { comments: Comment[]; unread: number }) => ({ ...out(r), comments: t?.comments ?? [], unread: t?.unread ?? 0 });
const markRead = (db: D1Database, reportId: unknown, memberId: string, at: string) =>
  db.prepare('INSERT INTO staff_report_reads (report_id, member_id, read_at) VALUES (?, ?, ?) ON CONFLICT (report_id, member_id) DO UPDATE SET read_at = excluded.read_at').bind(reportId, memberId, at);

/**
 * Conversations with something new for this person: on their own updates, any comment from someone else; on updates they
 * review, replies after they have taken part (commented or marked it reviewed). Shown in the Attention Centre until read.
 */
export async function unreadThreads(db: D1Database, me: Member) {
  const { results } = await db.prepare(`SELECT r.id, r.member_id, r.kind, r.scope, r.period_start, r.status, a.name AS author_name, a.role AS author_role, MAX(c.created_at) AS last_at, COUNT(*) AS n
    FROM staff_reports r JOIN members a ON a.id = r.member_id JOIN staff_report_comments c ON c.report_id = r.id
    LEFT JOIN staff_report_reads rd ON rd.report_id = r.id AND rd.member_id = ?
    WHERE c.member_id <> ? AND c.created_at > COALESCE(rd.read_at, '')
      AND (r.member_id = ? OR r.reviewed_by = ? OR EXISTS (SELECT 1 FROM staff_report_comments c2 WHERE c2.report_id = r.id AND c2.member_id = ?))
    GROUP BY r.id`).bind(me.id, me.id, me.id, me.id, me.id).all<Record<string, unknown>>();
  return results.filter(r => (r.scope !== 'firm' || hasFirm(me)) && (r.member_id === me.id || (r.status === 'Submitted' && canReview(me, { id: String(r.member_id), role: String(r.author_role) }, String(r.scope)))));
}

/** Activity counters are a snapshot taken when the report is saved; staff write the report itself. */
async function counters(db: D1Database, m: Member, scope: Scope, start: string, end: string) {
  const { from, to } = periodBounds(start, end);
  const n = async (sql: string, ...args: unknown[]) => Number((await db.prepare(sql).bind(...args).first<{ n: number }>())?.n ?? 0);
  const res: Record<string, number> = {
    workCompleted: await n('SELECT COUNT(*) AS n FROM tasks WHERE id IN (SELECT task_id FROM task_assignees WHERE member_id = ?) AND completed_at >= ? AND completed_at < ?', m.id, from, to),
    workDue: await n("SELECT COUNT(*) AS n FROM tasks WHERE id IN (SELECT task_id FROM task_assignees WHERE member_id = ?) AND due_date BETWEEN ? AND ? AND status NOT IN ('Published', 'Completed')", m.id, start, end),
  };
  if (scope === 'general' && hasDivision(m, 'marketing'))
    res.marketingActivities = await n("SELECT COUNT(*) AS n FROM mk_activities WHERE actor_id = ? AND kind = 'Activity' AND created_at >= ? AND created_at < ?", m.id, from, to);
  if (scope === 'firm') {
    res.pncAttempts = await n("SELECT COUNT(*) AS n FROM attempts WHERE actor_id = ? AND direction = 'out' AND created_at >= ? AND created_at < ?", m.id, from, to);
    res.checklistCompleted = await n('SELECT COUNT(*) AS n FROM checklist WHERE completed_by = ? AND completed_at >= ? AND completed_at < ?', m.id, from, to);
  }
  return res;
}

/* ---------------- My report ---------------- */
reports.get('/mine', async c => {
  const m = c.get('member');
  const q = periodQuery(c);
  requireScope(m, q.scope);
  const row = await c.env.DB.prepare('SELECT r.*, rv.name AS reviewed_by_name FROM staff_reports r LEFT JOIN members rv ON rv.id = r.reviewed_by WHERE r.member_id = ? AND r.kind = ? AND r.scope = ? AND r.period_start = ?')
    .bind(m.id, q.kind, q.scope, q.period.start).first<Record<string, unknown>>();
  const t = row ? (await threads(c.env.DB, m, [String(row.id)])).get(String(row.id)) : undefined;
  return c.json({ period: q.period, report: row ? withThread(row, t) : null });
});

const reportInput = z.object({
  kind: z.enum(REPORT_KINDS), scope: z.enum(REPORT_SCOPES), date: dateStr,
  completed: text(8000), inProgress: text(8000), blockers: text(8000), decisions: text(8000), nextPriorities: text(8000),
  submit: z.boolean().default(false), rev: rev.optional(),
});

reports.put('/mine', async c => {
  const m = c.get('member'), db = c.env.DB;
  const v = await body(c, reportInput);
  requireScope(m, v.scope);
  if (v.date > businessDate()) fail(400, 'Reports can’t be written for a future period.');
  if (v.submit && !REPORT_FIELDS.some(([k]) => v[k])) fail(400, 'Write something before submitting.');
  const p = reportPeriod(v.kind, v.date);
  const snap = JSON.stringify(await counters(db, m, v.scope, p.start, p.end));
  const t = nowIso(), status = v.submit ? 'Submitted' : 'Draft';
  const cur = await db.prepare('SELECT id, status, submitted_at FROM staff_reports WHERE member_id = ? AND kind = ? AND scope = ? AND period_start = ?').bind(m.id, v.kind, v.scope, p.start).first<Record<string, string | null>>();
  const submittedAt = v.submit ? t : null;
  if (!cur) {
    if (v.rev) fail(409, 'This report was removed or changed since you opened it. Refresh and try again.');
    const id = newId();
    try {
      await db.prepare(`INSERT INTO staff_reports (id, member_id, kind, scope, period_start, period_end, status, completed, in_progress, blockers, decisions, next_priorities, counters, submitted_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, m.id, v.kind, v.scope, p.start, p.end, status, v.completed, v.inProgress, v.blockers, v.decisions, v.nextPriorities, snap, submittedAt, t, t).run();
    } catch (e) {
      if (/UNIQUE/.test(String(e))) fail(409, 'You already started this report in another window. Refresh and try again.');
      throw e;
    }
    await audit(c, v.submit ? 'Submitted staff report' : 'Saved staff report draft', `${m.name}: ${v.kind} ${p.start}`, v.scope === 'firm' ? 'firm' : 'general');
    return c.json({ id }, 201);
  }
  if (!v.rev) fail(409, 'This report already exists. Refresh to edit the saved version.');
  // Any edit clears the previous review, so a reviewer always sees what was actually reviewed.
  const r = await db.prepare(`UPDATE staff_reports SET status = ?, completed = ?, in_progress = ?, blockers = ?, decisions = ?, next_priorities = ?, counters = ?, submitted_at = ?,
      reviewed_by = NULL, reviewed_at = NULL, review_note = '', updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
    .bind(status, v.completed, v.inProgress, v.blockers, v.decisions, v.nextPriorities, snap, submittedAt, t, cur.id, v.rev).run();
  assertUpdated(r, 'This report');
  await audit(c, v.submit ? 'Submitted staff report' : 'Saved staff report draft', `${m.name}: ${v.kind} ${p.start}`, v.scope === 'firm' ? 'firm' : 'general');
  return c.json({ id: cur.id });
});

/* ---------------- Review (administrators) ---------------- */
reports.get('/team', async c => {
  const m = c.get('member'), db = c.env.DB;
  if (!isAdmin(m)) fail(403, 'Reviewing staff updates is for administrators.');
  const q = periodQuery(c);
  requireScope(m, q.scope);
  const { results: people } = await db.prepare('SELECT * FROM members WHERE active = 1 ORDER BY name').all<Record<string, unknown>>();
  const { results: rows } = await db.prepare('SELECT r.*, rv.name AS reviewed_by_name FROM staff_reports r LEFT JOIN members rv ON rv.id = r.reviewed_by WHERE r.kind = ? AND r.scope = ? AND r.period_start = ?')
    .bind(q.kind, q.scope, q.period.start).all<Record<string, unknown>>();
  const th = await threads(db, m, rows.filter(r => r.status === 'Submitted').map(r => String(r.id)));
  const team = people.map(memberFromRow).filter(p => (q.scope !== 'firm' || hasFirm(p)) && canReview(m, p, q.scope)).map(p => {
    const r = rows.find(x => x.member_id === p.id);
    // Drafts: status only, never the text.
    const report = r && r.status === 'Submitted' ? withThread(r, th.get(String(r.id))) : null;
    return { memberId: p.id, name: p.name, title: p.title, status: r ? String(r.status) : 'Not started', report };
  });
  return c.json({ period: q.period, team });
});

async function visibleReport(c: Context<AppEnv>, id: string) {
  const m = c.get('member');
  const r = await c.env.DB.prepare('SELECT r.*, a.name AS author_name, a.role AS author_role, rv.name AS reviewed_by_name FROM staff_reports r JOIN members a ON a.id = r.member_id LEFT JOIN members rv ON rv.id = r.reviewed_by WHERE r.id = ?')
    .bind(id).first<Record<string, unknown>>();
  if (!r) fail(404, 'Report not found.');
  const own = r!.member_id === m.id;
  if (!own && !(r!.status === 'Submitted' && canReview(m, { id: String(r!.member_id), role: String(r!.author_role) }, String(r!.scope)))) fail(404, 'Report not found.');
  return r!;
}

/**
 * Every update the person may read, newest first: their own (drafts included), and submitted updates by people
 * they review. Same rules as the rest of the page: nobody else's draft text, firm updates only with JD&Co access.
 */
reports.get('/all', async c => {
  const m = c.get('member'), db = c.env.DB;
  const kind = c.req.query('kind'), scope = c.req.query('scope'), who = c.req.query('member');
  const where: string[] = [], args: unknown[] = [];
  if (kind && (REPORT_KINDS as readonly string[]).includes(kind)) { where.push('r.kind = ?'); args.push(kind); }
  if (scope && (REPORT_SCOPES as readonly string[]).includes(scope)) { where.push('r.scope = ?'); args.push(scope); }
  if (who) { where.push('r.member_id = ?'); args.push(who); }
  const { results } = await db.prepare(`SELECT r.*, a.name AS author_name, a.role AS author_role, a.title AS author_title, rv.name AS reviewed_by_name
    FROM staff_reports r JOIN members a ON a.id = r.member_id LEFT JOIN members rv ON rv.id = r.reviewed_by
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.period_start DESC, r.kind, a.name LIMIT 2000`).bind(...args).all<Record<string, unknown>>();
  const visible = results.filter(r => (r.scope !== 'firm' || hasFirm(m)) &&
    (r.member_id === m.id || (r.status === 'Submitted' && canReview(m, { id: String(r.member_id), role: String(r.author_role) }, String(r.scope)))));
  const more = visible.length > 300;
  const th = await threads(db, m, visible.slice(0, 300).map(r => String(r.id)));
  return c.json({
    reports: visible.slice(0, 300).map(r => ({ ...withThread(r, th.get(String(r.id))), authorName: r.author_name, authorTitle: r.author_title ?? '' })),
    people: [...new Map(visible.map(r => [String(r.member_id), String(r.author_name)])).entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    more,
  });
});

reports.get('/:id', async c => {
  const r = await visibleReport(c, c.req.param('id'));
  const t = (await threads(c.env.DB, c.get('member'), [String(r.id)])).get(String(r.id));
  return c.json({ report: { ...withThread(r, t), authorName: r.author_name } });
});

/** Feedback from a reviewer, or a reply from the author. Reviewers can write only on submitted updates; the author always can. */
reports.post('/:id/comments', async c => {
  const m = c.get('member'), db = c.env.DB;
  const v = await body(c, z.object({ body: z.string().trim().min(1, 'Write something first').max(4000), section: z.string().default('') }));
  if (v.section && !SECTIONS.includes(v.section)) fail(400, 'Unknown part of the update.');
  const r = await visibleReport(c, c.req.param('id'));
  const id = newId(), t = nowIso();
  await db.batch([
    db.prepare('INSERT INTO staff_report_comments (id, report_id, member_id, section, body, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id, r.id, m.id, v.section, v.body, t),
    markRead(db, r.id, m.id, t), // writing counts as reading everything before it
  ]);
  await audit(c, r.member_id === m.id ? 'Replied on staff update' : 'Gave feedback on staff update', `${r.author_name}: ${r.kind} ${r.period_start}`, r.scope === 'firm' ? 'firm' : 'general');
  return c.json({ id }, 201);
});

/** Only the person who wrote a comment can remove it. */
reports.delete('/:id/comments/:cid', async c => {
  const m = c.get('member');
  const r = await visibleReport(c, c.req.param('id'));
  const res = await c.env.DB.prepare('DELETE FROM staff_report_comments WHERE id = ? AND report_id = ? AND member_id = ?').bind(c.req.param('cid'), r.id, m.id).run();
  if (!res.meta.changes) fail(404, 'Comment not found, or it isn’t yours.');
  await audit(c, 'Removed own comment on staff update', `${r.author_name}: ${r.kind} ${r.period_start}`, r.scope === 'firm' ? 'firm' : 'general');
  return c.json({ ok: true });
});

reports.post('/:id/read', async c => {
  const r = await visibleReport(c, c.req.param('id'));
  await markRead(c.env.DB, r.id, c.get('member').id, nowIso()).run();
  return c.json({ ok: true });
});

reports.post('/:id/review', async c => {
  const v = await body(c, z.object({ note: text(4000), rev }));
  const r = await visibleReport(c, c.req.param('id'));
  if (r.member_id === c.get('member').id) fail(403, 'Someone else reviews your report.');
  const res = await c.env.DB.prepare("UPDATE staff_reports SET reviewed_by = ?, reviewed_at = ?, review_note = ?, rev = rev + 1 WHERE id = ? AND rev = ? AND status = 'Submitted'")
    .bind(c.get('member').id, nowIso(), v.note, r.id, v.rev).run();
  assertUpdated(res, 'This report');
  // The review note also goes into the conversation, so it isn't lost when the update is edited later.
  if (v.note) {
    const t = nowIso();
    await c.env.DB.batch([
      c.env.DB.prepare('INSERT INTO staff_report_comments (id, report_id, member_id, section, body, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(newId(), r.id, c.get('member').id, '', v.note, t),
      markRead(c.env.DB, r.id, c.get('member').id, t),
    ]);
  }
  await audit(c, 'Reviewed staff report', `${r.author_name}: ${r.kind} ${r.period_start}`, r.scope === 'firm' ? 'firm' : 'general');
  return c.json({ ok: true });
});

/** Plain-text recap to download. It isn't sent anywhere. */
reports.get('/:id/recap', async c => {
  const r = await visibleReport(c, c.req.param('id'));
  const counts = Object.entries(JSON.parse(String(r.counters || '{}')) as Record<string, number>).map(([k, n]) => `  ${k.replace(/([A-Z])/g, ' $1').toLowerCase()}: ${n}`);
  const period = r.kind === 'daily' ? String(r.period_start) : `${r.period_start} to ${r.period_end}`;
  const lines = [
    `Momentum ${r.kind} update (${r.scope === 'firm' ? 'JD&Co Law Firm' : 'general'})`, `${r.author_name} · ${period} · ${r.status}`, '',
    ...REPORT_FIELDS.flatMap(([k, label]) => [label.toUpperCase(), String(r[k.replace(/[A-Z]/g, x => '_' + x.toLowerCase())] || '—'), '']),
    'ACTIVITY SNAPSHOT (when saved)', ...(counts.length ? counts : ['  —']),
  ];
  const th = (await threads(c.env.DB, c.get('member'), [String(r.id)])).get(String(r.id))!;
  if (th.comments.length) lines.push('', 'FEEDBACK AND REPLIES', ...th.comments.map(x => `  ${x.createdAt.slice(0, 16).replace('T', ' ')} ${x.memberName}${x.section ? ` (on ${REPORT_FIELDS.find(([k]) => k === x.section)?.[1]})` : ''}: ${x.body}`));
  if (r.reviewed_at) lines.push('', `Reviewed by ${r.reviewed_by_name} on ${String(r.reviewed_at).slice(0, 10)}${r.review_note ? `: ${r.review_note}` : ''}`);
  return new Response(lines.join('\r\n'), {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': `attachment; filename="momentum-${r.kind}-update-${r.period_start}.txt"`, 'cache-control': 'no-store' },
  });
});
