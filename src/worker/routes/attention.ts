import { Hono } from 'hono';
import { z } from 'zod';
import { addDays, reportAlertsDue } from '../../shared/time';
import type { AppEnv } from '../env';
import { checkStaff, hasDivision, hasFirm, isAdmin } from '../policy';
import { audit, body, dateStr, fail, newId, nowIso, rev, rowsToApi, text } from '../util';
import { canSeeProgram } from './campaigns';
import { fileChartDeadlines } from './filechart';
import { taxFilingsDue } from './corporations';
import { faxRole, loadSettings as loadFaxSettings, seesAll as seesAllFaxes } from '../fax/core';
import { CALL_KIND, callLink, callsNeedingCallBack, callTitle, displayNumber, intakeMemberId } from '../phone/intake';
import { lineName } from '../phone/engine';
import { loadPhoneSettings } from '../phone/settings';
import { mccAlerts } from './mccops';
import { mccAlerts3 } from './mccreports';
import { unreadThreads } from './reports';
import { urgentLegalReminders } from './team';
import { mccAlerts4 } from './mccintegrations';
import { messageAlerts } from './messagelog';
import { emailAlerts } from './emailreplies';

/**
 * The attention centre: alerts derived from work the person is allowed to see, plus personal reminders.
 * Read, dismissed and snoozed states are per person. Dismissing hides an alert; it never completes the source.
 */
export const attention = new Hono<AppEnv>();

type Alert = { key: string; kind: string; title: string; detail: string; date: string; link: string; read?: boolean };

attention.get('/attention', async c => {
  const m = c.get('member'), db = c.env.DB;
  const due = reportAlertsDue();
  const today = due.today, soon = addDays(today, 1);
  const alerts: Alert[] = [];

  const { results: work } = await db.prepare("SELECT id, title, due_date, status FROM tasks WHERE id IN (SELECT task_id FROM task_assignees WHERE member_id = ?) AND due_date <> '' AND due_date <= ? AND status NOT IN ('Published', 'Completed')").bind(m.id, soon).all<Record<string, string>>();
  for (const t of work) alerts.push({ key: `task:${t.id}:${t.due_date}`, kind: t.due_date < today ? 'Overdue work' : 'Work due', title: t.title, detail: t.status, date: t.due_date, link: 'team' });
  // Work sent back to this person for revisions, with the latest note from the reviewer.
  const { results: revise } = await db.prepare(`SELECT t.id, t.title, t.due_date, t.updated_at,
      (SELECT f.body FROM task_feedback f WHERE f.task_id = t.id AND f.kind = 'revisions' ORDER BY f.created_at DESC, f.rowid DESC LIMIT 1) AS note
    FROM tasks t WHERE t.status = 'Needs revisions' AND t.id IN (SELECT task_id FROM task_assignees WHERE member_id = ?)`).bind(m.id).all<Record<string, string>>();
  for (const t of revise) alerts.push({ key: `revise:${t.id}:${t.updated_at}`, kind: 'Revisions requested', title: t.title, detail: (t.note || '').slice(0, 160), date: t.due_date || t.updated_at.slice(0, 10), link: 'team' });
  // Task tracker: tasks a teammate added to this person's tracker (until started), and open tasks due by tomorrow.
  const { results: mine } = await db.prepare(`SELECT t.id, t.title, t.status, t.due_date, t.created_at, a.name AS added_by_name FROM personal_tasks t LEFT JOIN members a ON a.id = t.added_by
    WHERE t.member_id = ? AND t.status <> 'Completed' AND ((t.added_by IS NOT NULL AND t.added_by <> t.member_id AND t.status = 'Not started') OR (t.due_date <> '' AND t.due_date <= ?))`).bind(m.id, soon).all<Record<string, string>>();
  for (const t of mine) {
    if (t.due_date && t.due_date <= soon) alerts.push({ key: `ptask-due:${t.id}:${t.due_date}`, kind: t.due_date < today ? 'Overdue task' : 'Task due', title: t.title, detail: t.status, date: t.due_date, link: 'trackers' });
    else alerts.push({ key: `ptask-new:${t.id}`, kind: 'New task for you', title: t.title, detail: `Added to your tracker by ${t.added_by_name ?? 'a teammate'}`, date: t.created_at.slice(0, 10), link: 'trackers' });
  }
  if (isAdmin(m)) {
    const { results } = await db.prepare("SELECT id, title, due_date, updated_at FROM tasks WHERE status = 'Ready for review'").all<Record<string, string>>();
    for (const t of results) alerts.push({ key: `review:${t.id}:${t.updated_at}`, kind: 'Ready for review', title: t.title, detail: 'Waiting for approval', date: t.due_date || t.updated_at.slice(0, 10), link: 'team' });
  }
  if (hasDivision(m, 'marketing')) {
    const [contacts, opps, programs] = await db.batch<Record<string, string>>([
      db.prepare("SELECT id, name, next_action, follow_up FROM mk_contacts WHERE owner_id = ? AND status = 'Active' AND follow_up <> '' AND follow_up <= ?").bind(m.id, today),
      db.prepare("SELECT id, title, next_action, follow_up FROM mk_opportunities WHERE owner_id = ? AND stage NOT IN ('Won', 'Lost') AND follow_up <> '' AND follow_up <= ?").bind(m.id, today),
      db.prepare("SELECT id, provider, renewal_date, visibility, account_owner_id, created_by FROM programs WHERE status IN ('Active', 'Trial') AND renewal_date BETWEEN ? AND ?").bind(addDays(today, -7), addDays(today, 30)),
    ]);
    for (const x of contacts.results) alerts.push({ key: `contact:${x.id}:${x.follow_up}`, kind: 'Follow-up', title: x.name, detail: x.next_action, date: x.follow_up, link: 'follow-ups' });
    for (const x of opps.results) alerts.push({ key: `opportunity:${x.id}:${x.follow_up}`, kind: 'Follow-up', title: x.title, detail: x.next_action, date: x.follow_up, link: 'follow-ups' });
    for (const x of programs.results) if (canSeeProgram(m, x.visibility) && (isAdmin(m) || x.account_owner_id === m.id || x.created_by === m.id))
      alerts.push({ key: `renewal:${x.id}:${x.renewal_date}`, kind: 'Program renewal', title: x.provider, detail: x.renewal_date < today ? 'Renewal date has passed' : 'Renews soon', date: x.renewal_date, link: 'programs' });
  }
  // Marketing Command Centre: tasks, blockers, approvals and notices.
  if (hasDivision(m, 'marketing')) alerts.push(...await mccAlerts(c), ...await mccAlerts3(c), ...await mccAlerts4(c), ...await emailAlerts(c));
  if (hasFirm(m)) {
    const { results } = await db.prepare("SELECT id, name, follow_up, next_action, data FROM pncs WHERE assigned_staff_id = ? AND status NOT IN ('Retained', 'Referred', 'Not retained', 'Closed')").bind(m.id).all<Record<string, string>>();
    for (const p of results) {
      if (p.follow_up && p.follow_up <= today) alerts.push({ key: `pnc:${p.id}:${p.follow_up}`, kind: 'PNC follow-up', title: p.name, detail: p.next_action, date: p.follow_up, link: `pnc/${p.id}` });
      const d = JSON.parse(p.data || '{}') as Record<string, string>;
      for (const [k, label] of [['limitationDate', 'Limitation date'], ['noticeDate', 'Notice date']] as const)
        if (d[k] && d[k] >= today && d[k] <= addDays(today, 30)) alerts.push({ key: `pnc-${k}:${p.id}:${d[k]}`, kind: label, title: p.name, detail: 'Within 30 days', date: d[k], link: `pnc/${p.id}` });
    }
    // Website enquiries no one has picked up yet: everyone at JD&Co sees them until someone is assigned or the status moves on from New.
    const { results: web } = await db.prepare("SELECT id, name, case_type, created_at FROM pncs WHERE web_link_id IS NOT NULL AND status = 'New' AND assigned_staff_id IS NULL ORDER BY created_at DESC LIMIT 50").all<Record<string, string>>();
    for (const p of web) alerts.push({ key: `pnc-web:${p.id}`, kind: 'Website enquiry', title: p.name, detail: `${p.case_type || 'New enquiry'} · needs someone assigned`, date: p.created_at.slice(0, 10), link: `pnc/${p.id}` });
    // Phone: missed calls, voicemails and after-hours messages still needing a call back go to the intake person (administrators, if no one is set).
    const ps = await loadPhoneSettings(db);
    const intake = await intakeMemberId(c.env, ps);
    if (intake ? intake === m.id : isAdmin(m)) for (const r of await callsNeedingCallBack(c.env, 50))
      alerts.push({ key: `call:${r.id}:${r.outcome}`, kind: CALL_KIND[r.outcome!] ?? 'Call', title: callTitle(r), detail: `${displayNumber(r.from_number || '') || 'Blocked number'} · ${lineName(ps, r.line!)} · call back`, date: r.started_at!.slice(0, 10), link: callLink(r) });
    // File chart: this person's files with a next deadline that has passed or is due by tomorrow.
    for (const f of await fileChartDeadlines(db, m.id, soon))
      alerts.push({ key: `filechart:${f.id}:${f.next_deadline}`, kind: f.next_deadline < today ? 'File deadline passed' : 'File deadline', title: f.file_number ? `${f.file_number} ${f.client_matter}` : f.client_matter, detail: (f.next_action || '').slice(0, 160), date: f.next_deadline, link: 'file-chart' });
    // Fax Centre: unassigned incoming faxes (intake and management), faxes assigned to this person, unresolved failures and Box filing problems.
    const fs = await loadFaxSettings(db);
    const all = seesAllFaxes(faxRole(m, fs));
    const { results: faxes } = await db.prepare(`SELECT id, ref_no, direction, status, from_number, to_number, organization, pages, assigned_id, sender_id, failure_reason, box_status, box_error,
        received_at, updated_at, COALESCE(received_at, submitted_at, created_at) AS at FROM fax_records
      WHERE (direction = 'in' AND status = 'Received' AND processed_at IS NULL AND ((assigned_id IS NULL AND ?1) OR assigned_id = ?2))
         OR (direction = 'out' AND status IN ('Failed', 'Unknown') AND resolved_at IS NULL AND (?1 OR sender_id = ?2))
         OR (box_status = 'Failed' AND (?1 OR assigned_id = ?2 OR sender_id = ?2))`).bind(all ? 1 : 0, m.id).all<Record<string, any>>();
    for (const f of faxes) {
      const ref = String(f.ref_no).padStart(6, '0'), date = String(f.at).slice(0, 10);
      if (f.box_status === 'Failed') alerts.push({ key: `fax-box:${f.id}:${f.updated_at}`, kind: 'Fax not filed in Box', title: `Fax ${ref}`, detail: String(f.box_error).slice(0, 160), date, link: `fax/${f.id}` });
      if (f.direction === 'in' && f.status === 'Received') alerts.push(f.assigned_id === m.id
        ? { key: `fax-assigned:${f.id}`, kind: 'Fax assigned to you', title: `Fax ${ref}${f.organization ? ` from ${f.organization}` : ''}`, detail: `${f.pages} pages · mark it processed when done`, date, link: `fax/${f.id}` }
        : { key: `fax-unassigned:${f.id}`, kind: 'Unassigned fax', title: `Fax ${ref}${f.organization ? ` from ${f.organization}` : ''}`, detail: `${f.pages} pages · needs assigning`, date, link: `fax/${f.id}` });
      if (f.direction === 'out' && (f.status === 'Failed' || f.status === 'Unknown')) alerts.push({ key: `fax-failed:${f.id}:${f.updated_at}`, kind: f.status === 'Unknown' ? 'Fax status unknown' : 'Fax failed',
        title: `Fax ${ref} to ${f.organization}`, detail: String(f.failure_reason).slice(0, 160), date, link: `fax/${f.id}` });
    }
  }
  // Missing staff updates: daily from 5 p.m. New York on weekdays; weekly from Friday 5 p.m.
  if (due.daily || due.weekly) {
    const { results } = await db.prepare("SELECT kind, period_start FROM staff_reports WHERE member_id = ? AND scope = 'general' AND status = 'Submitted' AND period_start IN (?, ?)").bind(m.id, today, due.weekStart).all<{ kind: string; period_start: string }>();
    if (due.daily && !results.some(r => r.kind === 'daily' && r.period_start === today))
      alerts.push({ key: `report:daily:${today}`, kind: 'EOD Report', title: 'Submit today’s daily update', detail: 'Due by end of day', date: today, link: 'updates' });
    if (due.weekly && !results.some(r => r.kind === 'weekly' && r.period_start === due.weekStart))
      alerts.push({ key: `report:weekly:${due.weekStart}`, kind: 'EOD Report', title: 'Submit this week’s update', detail: `Week of ${due.weekStart}`, date: today, link: 'updates' });
  }
  // Message tracker: calls, voicemails and emails waiting for this person to answer them.
  if (hasFirm(m)) alerts.push(...await messageAlerts(db, m.id, today));
  // Urgent legal reminders on the team calendar, from two days before.
  for (const r of await urgentLegalReminders(db, m))
    alerts.push({ key: `cal-legal:${r.id}:${r.updated_at}`, kind: 'Urgent legal reminder', title: r.title, detail: `${r.start_date === r.end_date ? r.start_date : `${r.start_date} to ${r.end_date}`}${r.start_time ? ` at ${r.start_time}` : ''}`, date: r.start_date, link: 'calendar' });
  // New feedback on my staff updates, and replies on updates I review.
  for (const r of await unreadThreads(db, m)) {
    const mine = r.member_id === m.id, when = r.kind === 'daily' ? String(r.period_start) : `week of ${r.period_start}`;
    alerts.push({ key: `report-thread:${r.id}:${r.last_at}`, kind: mine ? 'Feedback on your update' : 'Reply on an EOD report', title: mine ? `Your ${r.kind} update (${when})` : `${r.author_name}’s ${r.kind} update (${when})`,
      detail: `${r.n} new comment${Number(r.n) === 1 ? '' : 's'}`, date: String(r.last_at).slice(0, 10), link: `updates/${r.id}` });
  }
  // Accounting: income tax filings due within two weeks or overdue (the person responsible, or accounting administrators when no one is).
  if (hasDivision(m, 'accounting')) for (const f of await taxFilingsDue(db, m, addDays(today, 14)))
    alerts.push({ key: `tax:${f.id}:${f.due}:${f.status}`, kind: f.due < today ? 'Tax filing overdue' : 'Tax filing due', title: `${f.name}: ${f.authority} ${f.form}`, detail: `Year ending ${f.year_end} · ${f.status}`, date: f.due, link: 'tax-filings' });
  // Publishing Studio: unread notices (assignments, feedback, revision requests, deadlines, releases).
  const { results: pub } = await db.prepare('SELECT id, kind, title, detail, link, created_at FROM pub_notices WHERE member_id = ? AND read_at IS NULL ORDER BY created_at DESC LIMIT 50').bind(m.id).all<Record<string, string>>();
  for (const n of pub) alerts.push({ key: `pub:${n.id}`, kind: n.kind, title: n.title, detail: n.detail, date: n.created_at.slice(0, 10), link: n.link });
  // Announcements this person hasn't read yet. Reading one (Announcements › Mark as read) clears the alert.
  const { results: news } = await db.prepare(`SELECT a.id, a.title, a.posted_at, p.name AS posted_by FROM announcements a LEFT JOIN members p ON p.id = a.posted_by
    WHERE a.status = 'Published' AND NOT EXISTS (SELECT 1 FROM announcement_reads r WHERE r.announcement_id = a.id AND r.member_id = ?)`).bind(m.id).all<Record<string, string>>();
  for (const a of news) alerts.push({ key: `announcement:${a.id}`, kind: 'New announcement', title: a.title, detail: a.posted_by ? `From ${a.posted_by}` : '', date: a.posted_at.slice(0, 10), link: 'announcements' });
  // Expense claims: waiting for review (administrators who can review them), and the submitter's own claims reviewed in the last 14 days.
  const { results: claimRows } = await db.prepare(`SELECT e.id, e.member_id, e.division, e.company, e.amount_cents, e.currency, e.status, e.charge_date, e.reviewed_at, s.name AS member_name
    FROM team_expenses e JOIN members s ON s.id = e.member_id WHERE (e.status = 'Submitted' AND ?1) OR (e.member_id = ?2 AND e.status <> 'Submitted' AND e.reviewed_at >= ?3)`)
    .bind(isAdmin(m), m.id, new Date(Date.now() - 14 * 86400000).toISOString()).all<Record<string, string>>();
  for (const e of claimRows) {
    const amount = `${(Number(e.amount_cents) / 100).toFixed(2)} ${e.currency}`;
    if (e.status === 'Submitted') {
      if ((e.member_id !== m.id || m.role === 'Owner') && (!e.division || hasDivision(m, e.division)))
        alerts.push({ key: `claim-review:${e.id}`, kind: 'Expense to review', title: `${e.company}, ${amount}`, detail: `Submitted by ${e.member_name}`, date: e.charge_date, link: 'claims' });
    } else if (e.member_id === m.id) {
      alerts.push({ key: `claim-reviewed:${e.id}:${e.status}`, kind: 'Expense claim', title: `${e.company}, ${amount}`, detail: e.status, date: e.reviewed_at.slice(0, 10), link: 'claims' });
    }
  }
  const { results: rem } = await db.prepare("SELECT id, title, notes, due_date, scope FROM reminders WHERE assignee_id = ? AND status = 'Open' AND due_date <= ?").bind(m.id, today).all<Record<string, string>>();
  for (const r of rem) if (r.scope !== 'firm' || hasFirm(m)) alerts.push({ key: `reminder:${r.id}`, kind: 'Reminder', title: r.title, detail: r.notes, date: r.due_date, link: 'attention' });

  const { results: states } = await db.prepare('SELECT alert_key, state, snooze_until FROM alert_states WHERE member_id = ?').bind(m.id).all<{ alert_key: string; state: string; snooze_until: string }>();
  const byKey = new Map(states.map(s => [s.alert_key, s]));
  // Snoozes expire by business date: on the snooze date the alert comes back.
  const shown = alerts.filter(a => {
    const s = byKey.get(a.key);
    if (s?.state === 'dismissed') return false;
    if (s?.state === 'snoozed' && s.snooze_until > today) return false;
    a.read = s?.state === 'read';
    return true;
  }).sort((a, b) => a.date.localeCompare(b.date));
  return c.json({ today, alerts: shown, hidden: alerts.length - shown.length });
});

attention.post('/attention/state', async c => {
  const m = c.get('member');
  const v = await body(c, z.object({ key: z.string().min(3).max(300), state: z.enum(['read', 'dismissed', 'snoozed', 'clear']), snoozeUntil: dateStr.optional() }));
  const today = reportAlertsDue().today;
  if (v.state === 'snoozed' && (!v.snoozeUntil || v.snoozeUntil <= today)) fail(400, 'Snooze until a later date.');
  // Marking an announcement alert read (or dismissing it) counts as reading the announcement.
  const ann = /^announcement:([\w-]+)$/.exec(v.key)?.[1];
  if (ann && (v.state === 'read' || v.state === 'dismissed')) {
    await c.env.DB.prepare(`INSERT INTO announcement_reads (announcement_id, member_id, read_at) SELECT id, ?, ? FROM announcements WHERE id = ? AND status = 'Published' ON CONFLICT DO NOTHING`)
      .bind(m.id, nowIso(), ann).run();
    return c.json({ ok: true });
  }
  // Command Centre notices are read once seen; critical exceptions can be snoozed but never dismissed.
  const mcn = /^mcn:([w-]+)$/.exec(v.key)?.[1];
  if (mcn && (v.state === 'read' || v.state === 'dismissed')) {
    await c.env.DB.prepare('UPDATE mc_notices SET read_at = COALESCE(read_at, ?) WHERE id = ? AND member_id = ?').bind(nowIso(), mcn, m.id).run();
    return c.json({ ok: true });
  }
  if (v.key.startsWith('mc-critical:') && v.state === 'dismissed') fail(400, 'Critical items can be snoozed, not dismissed. Resolve the task to clear it.');
  if (v.state === 'clear') await c.env.DB.prepare('DELETE FROM alert_states WHERE member_id = ? AND alert_key = ?').bind(m.id, v.key).run();
  else await c.env.DB.prepare(`INSERT INTO alert_states (member_id, alert_key, state, snooze_until, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (member_id, alert_key) DO UPDATE SET state = excluded.state, snooze_until = excluded.snooze_until, updated_at = excluded.updated_at`)
    .bind(m.id, v.key, v.state, v.state === 'snoozed' ? v.snoozeUntil : '', nowIso()).run();
  return c.json({ ok: true });
});

/* ---------------- Reminders ---------------- */
attention.get('/reminders', async c => {
  const m = c.get('member');
  const { results } = await c.env.DB.prepare(`SELECT r.*, a.name AS assignee_name, cr.name AS creator_name FROM reminders r JOIN members a ON a.id = r.assignee_id JOIN members cr ON cr.id = r.creator_id
    WHERE (r.assignee_id = ?1 OR r.creator_id = ?1) AND (r.status = 'Open' OR r.completed_at >= ?2) ORDER BY r.status = 'Done', r.due_date LIMIT 500`)
    .bind(m.id, new Date(Date.now() - 14 * 86400000).toISOString()).all<Record<string, unknown>>();
  return c.json({ reminders: rowsToApi(results.filter(r => r.scope !== 'firm' || hasFirm(m))) });
});

attention.post('/reminders', async c => {
  const m = c.get('member'), db = c.env.DB;
  const v = await body(c, z.object({ title: z.string().trim().min(1, 'is required').max(200), notes: text(2000), dueDate: dateStr, assigneeId: z.string().min(1).nullable().default(null), scope: z.enum(['general', 'firm']).default('general') }));
  const assigneeId = v.assigneeId || m.id;
  // Non-administrators create reminders for themselves only.
  if (assigneeId !== m.id && !isAdmin(m)) fail(403, 'You can create reminders for yourself only.');
  if (v.scope === 'firm' && !hasFirm(m)) fail(403, 'Firm reminders need JD&Co Law Firm access.');
  // Firm reminders need firm access for both the creator and the assignee.
  await checkStaff(db, assigneeId, v.scope === 'firm' ? 'jdco' : null, 'assignee');
  const id = newId(), t = nowIso();
  await db.prepare("INSERT INTO reminders (id, title, notes, due_date, assignee_id, creator_id, scope, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?)")
    .bind(id, v.title, v.notes, v.dueDate, assigneeId, m.id, v.scope, t, t).run();
  await audit(c, 'Created reminder', v.title, v.scope === 'firm' ? 'firm' : 'general');
  return c.json({ id }, 201);
});

attention.post('/reminders/:id/complete', async c => {
  const m = c.get('member'), db = c.env.DB;
  const v = await body(c, z.object({ rev }));
  const r = await db.prepare('SELECT * FROM reminders WHERE id = ?').bind(c.req.param('id')).first<Record<string, string>>();
  if (!r || (r.assignee_id !== m.id && r.creator_id !== m.id) || (r.scope === 'firm' && !hasFirm(m))) fail(404, 'Reminder not found.');
  if (r!.status === 'Done') fail(409, 'This reminder is already complete.');
  const res = await db.prepare("UPDATE reminders SET status = 'Done', completed_by = ?, completed_at = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ? AND status = 'Open'")
    .bind(m.id, nowIso(), nowIso(), r!.id, v.rev).run();
  if (!res.meta.changes) fail(409, 'This reminder was changed or completed since you opened it. Refresh and try again.');
  await audit(c, 'Completed reminder', r!.title, r!.scope === 'firm' ? 'firm' : 'general');
  return c.json({ ok: true });
});
