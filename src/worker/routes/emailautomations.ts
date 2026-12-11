import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { requireDivision } from '../policy';
import { assertUpdated, audit, body, fail, newId, nowIso, rev, rowsToApi, text, toApi } from '../util';
import { stepsSchema, stopRuns, triggerSchema, type Step, type Trigger } from '../email/automation';
import { canUseBrand, loadBrands, requireBrand, type BrandRow } from '../email/consent';
import { canReview, canSend, isLicensee } from './email';

/**
 * Email automations (Phase 3). Approved like mailings: someone other than the author reviews, and JD Law (or a brand
 * that asks for it) also needs a lawyer. Any change needs approving again, and only an approved version can run.
 */
export const emailAutomations = new Hono<AppEnv>();
emailAutomations.use('*', async (c, next) => { requireDivision(c, 'marketing'); await next(); });

const relevance = z.array(z.string().trim().min(1).max(100)).max(30).default([]);
const input = z.object({ name: z.string().trim().min(1, 'is required').max(150), trigger: triggerSchema, steps: stepsSchema, relevance });

const senderRow = (db: D1Database, brand: string) => db.prepare('SELECT * FROM email_senders WHERE brand = ?').bind(brand).first<Record<string, unknown>>();
const needsLicensee = (s: Record<string, unknown> | null, b: BrandRow) => b.id === 'jdco' || !!Number(s?.requires_licensee_approval ?? 0);

async function load(c: Context<AppEnv>, id: string) {
  const r = await c.env.DB.prepare('SELECT a.*, m.name AS created_by_name, e.name AS edited_by_name FROM email_automations a LEFT JOIN members m ON m.id = a.created_by LEFT JOIN members e ON e.id = a.edited_by WHERE a.id = ?')
    .bind(id).first<Record<string, unknown>>();
  const brand = r ? (await loadBrands(c.env.DB)).find(b => b.id === r.brand) : undefined;
  if (!r || !brand || !canUseBrand(c.get('member'), brand)) fail(404, 'Automation not found.');
  return { a: r!, brand: brand! };
}

/** Checks the things a trigger and steps point at belong to this brand. */
async function checkRefs(db: D1Database, brand: string, t: Trigger, steps: Step[]) {
  if (t.type === 'form_submitted' && !(await db.prepare('SELECT 1 FROM email_forms WHERE id = ? AND brand = ?').bind(t.formId, brand).first())) fail(400, 'Choose a sign-up form of this brand.');
  if (t.type === 'clicked' && t.mailingId && !(await db.prepare('SELECT 1 FROM mailings WHERE id = ? AND brand = ? AND automation_id IS NULL').bind(t.mailingId, brand).first())) fail(400, 'Choose a mailing of this brand.');
  if (t.type === 'date_field' && !(await db.prepare("SELECT 1 FROM email_fields WHERE brand = ? AND key = ? AND type = 'date'").bind(brand, t.field).first())) fail(400, 'Choose a date field of this brand.');
  for (const [i, s] of steps.entries()) {
    if (s.type === 'send') {
      const tp = await db.prepare("SELECT status FROM email_templates WHERE id = ? AND (brand = ? OR brand IS NULL)").bind(s.templateId, brand).first<{ status: string }>();
      if (!tp || tp.status === 'Archived') fail(400, `Step ${i + 1}: choose a template of this brand.`);
    }
    if (s.type === 'task' && s.assigneeId && !(await db.prepare('SELECT 1 FROM members WHERE id = ? AND active = 1').bind(s.assigneeId).first())) fail(400, `Step ${i + 1}: choose someone on the team.`);
  }
}

/** Every email's template must be approved; their versions are fixed into the approved automation. */
async function fixTemplates(db: D1Database, steps: Step[]) {
  const out: Step[] = [];
  for (const [i, s] of steps.entries()) {
    if (s.type !== 'send') { out.push(s); continue; }
    const tp = await db.prepare('SELECT name, status, version FROM email_templates WHERE id = ?').bind(s.templateId).first<{ name: string; status: string; version: number }>();
    if (!tp || tp.status !== 'Approved') fail(409, `Step ${i + 1}: the template “${tp?.name ?? ''}” needs approving first (Templates).`);
    out.push({ ...s, templateVersion: tp!.version });
  }
  return out;
}

const parse = (r: Record<string, unknown>) => ({ ...toApi<Record<string, unknown>>(r), trigger: JSON.parse(String(r.trigger)), steps: JSON.parse(String(r.steps)), relevance: JSON.parse(String(r.relevance || '[]')) });

emailAutomations.get('/automations', async c => {
  const m = c.get('member'), db = c.env.DB, brands = (await loadBrands(db)).filter(b => canUseBrand(m, b));
  if (!brands.length) return c.json({ automations: [] });
  const { results } = await db.prepare(`SELECT a.id, a.brand, a.name, a.trigger, a.status, a.approval_status, a.approved_rev, a.content_rev, a.pause_reason, a.activated_at, a.updated_at,
      (SELECT COUNT(*) FROM email_automation_runs r WHERE r.automation_id = a.id AND r.status = 'Active') AS active_runs,
      (SELECT COUNT(*) FROM email_automation_runs r WHERE r.automation_id = a.id) AS total_runs,
      (SELECT COALESCE(SUM(ml.sent_count), 0) FROM mailings ml WHERE ml.automation_id = a.id) AS sent,
      (SELECT COALESCE(SUM(ml.click_count), 0) FROM mailings ml WHERE ml.automation_id = a.id) AS clicked
    FROM email_automations a WHERE a.status <> 'Archived' AND a.brand IN (${brands.map(() => '?').join(',')}) ORDER BY a.status = 'Active' DESC, a.updated_at DESC`).bind(...brands.map(b => b.id)).all<Record<string, unknown>>();
  return c.json({ automations: results.map(r => ({ ...toApi<Record<string, unknown>>(r), trigger: JSON.parse(String(r.trigger)) })) });
});

emailAutomations.get('/automations/:id', async c => {
  const { a, brand } = await load(c, c.req.param('id'));
  const db = c.env.DB, me = c.get('member'), sRow = await senderRow(db, brand.id);
  const [approvals, runs, counts, emails] = await db.batch<Record<string, unknown>>([
    db.prepare('SELECT x.*, m.name AS actor_name FROM email_automation_approvals x LEFT JOIN members m ON m.id = x.actor_id WHERE x.automation_id = ? ORDER BY x.at DESC LIMIT 50').bind(a.id),
    db.prepare(`SELECT r.id, r.rev, r.step, r.status, r.outcome, r.cycle, r.next_at, r.started_at, r.ended_at, s.email FROM email_automation_runs r JOIN subscribers s ON s.id = r.subscriber_id
      WHERE r.automation_id = ? ORDER BY r.started_at DESC LIMIT 100`).bind(a.id),
    db.prepare('SELECT status, COUNT(*) AS n FROM email_automation_runs WHERE automation_id = ? GROUP BY status').bind(a.id),
    db.prepare(`SELECT am.rev, am.step, ml.id, ml.name, ml.status, ml.pause_reason, ml.sent_count, ml.delivered_count, ml.click_count, ml.unsubscribe_count, ml.bounce_count, ml.complaint_count,
      (SELECT COUNT(*) FROM mailing_recipients r WHERE r.mailing_id = ml.id AND r.status = 'Skipped') AS skipped
      FROM email_automation_mailings am JOIN mailings ml ON ml.id = am.mailing_id WHERE am.automation_id = ? ORDER BY am.rev DESC, am.step`).bind(a.id),
  ]);
  const isAuthor = me.id === a.created_by || me.id === a.edited_by;
  return c.json({
    automation: parse(a), approvals: rowsToApi(approvals.results), runs: rowsToApi(runs.results), emails: rowsToApi(emails.results),
    counts: Object.fromEntries(counts.results.map(r => [String(r.status), Number(r.n)])), frequencyDays: brand.frequencyDays,
    can: { review: !isAuthor && (await canReview(c, brand)), license: needsLicensee(sRow, brand) && isLicensee(me, brand), run: await canSend(c), needsLicensee: needsLicensee(sRow, brand) },
  });
});

emailAutomations.post('/automations', async c => {
  const v = await body(c, input.extend({ brand: z.string() }));
  const b = await requireBrand(c, v.brand);
  await checkRefs(c.env.DB, b.id, v.trigger, v.steps);
  const id = newId(), t = nowIso(), me = c.get('member').id;
  await c.env.DB.prepare(`INSERT INTO email_automations (id, brand, name, trigger, steps, relevance, created_by, edited_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, b.id, v.name, JSON.stringify(v.trigger), JSON.stringify(v.steps), JSON.stringify(v.relevance), me, me, t, t).run();
  await audit(c, 'Created email automation', `${b.name}: ${v.name}`);
  return c.json({ id }, 201);
});

emailAutomations.put('/automations/:id', async c => {
  const v = await body(c, input.extend({ rev }));
  const { a, brand } = await load(c, c.req.param('id'));
  if (a.status === 'Active') fail(409, 'Pause the automation before changing it.');
  if (a.status === 'Archived') fail(409, 'This automation is archived.');
  await checkRefs(c.env.DB, brand.id, v.trigger, v.steps);
  const db = c.env.DB, me = c.get('member').id;
  const r = await db.prepare(`UPDATE email_automations SET name = ?, trigger = ?, steps = ?, relevance = ?, content_rev = content_rev + 1, approval_status = 'Not submitted', approved_rev = NULL,
      edited_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
    .bind(v.name, JSON.stringify(v.trigger), JSON.stringify(v.steps), JSON.stringify(v.relevance), me, nowIso(), a.id, v.rev).run();
  assertUpdated(r, 'This automation');
  await audit(c, 'Changed email automation', `${brand.name}: ${v.name}`);
  return c.json({ ok: true });
});

/* ---------------- Approval ---------------- */
const record = (db: D1Database, a: Record<string, unknown>, action: string, actor: string, role: string, comment: string) =>
  db.prepare('INSERT INTO email_automation_approvals (id, automation_id, rev, action, actor_id, role, comment, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(newId(), a.id, a.content_rev, action, actor, role, comment, nowIso());
async function approvalsSinceSubmit(db: D1Database, id: string, contentRev: number) {
  const { results } = await db.prepare('SELECT action, actor_id, role FROM email_automation_approvals WHERE automation_id = ? AND rev = ? ORDER BY at, rowid').bind(id, contentRev).all<{ action: string; actor_id: string; role: string }>();
  const last = results.map(x => x.action).lastIndexOf('submitted');
  return last < 0 ? [] : results.slice(last + 1).filter(x => x.action === 'approved');
}

emailAutomations.post('/automations/:id/submit', async c => {
  const v = await body(c, z.object({ rev, comment: text(1000) }));
  const { a } = await load(c, c.req.param('id'));
  if (!['Not submitted', 'Changes requested'].includes(String(a.approval_status))) fail(409, 'This automation is already in review or approved.');
  await fixTemplates(c.env.DB, JSON.parse(String(a.steps)) as Step[]);
  const db = c.env.DB;
  const [r] = await db.batch([
    db.prepare("UPDATE email_automations SET approval_status = 'In review', updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?").bind(nowIso(), a.id, v.rev),
    record(db, a, 'submitted', c.get('member').id, 'author', v.comment),
  ]);
  assertUpdated(r, 'This automation');
  await audit(c, 'Sent email automation for review', String(a.name));
  return c.json({ ok: true });
});

emailAutomations.post('/automations/:id/approve', async c => {
  const v = await body(c, z.object({ rev, comment: text(1000) }));
  const { a, brand } = await load(c, c.req.param('id'));
  if (a.approval_status !== 'In review') fail(409, 'This automation isn’t waiting for review.');
  const db = c.env.DB, me = c.get('member'), sRow = await senderRow(db, brand.id);
  const isAuthor = me.id === a.created_by || me.id === a.edited_by;
  const licensee = needsLicensee(sRow, brand);
  const roles: string[] = [];
  if (!isAuthor && (await canReview(c, brand))) roles.push('reviewer');
  if (licensee && isLicensee(me, brand)) roles.push('licensee');
  if (!roles.length) fail(403, isAuthor ? 'Someone other than the author has to review this automation.' : 'Only reviewers and marketing managers can approve automations.');
  const before = await approvalsSinceSubmit(db, String(a.id), Number(a.content_rev));
  if (before.some(x => x.actor_id === me.id)) fail(409, 'You’ve already approved this version.');
  const all = [...before.map(x => x.role), roles.join('+')].join('+').split('+');
  const done = all.includes('reviewer') && (!licensee || all.includes('licensee'));
  const steps = done ? await fixTemplates(db, JSON.parse(String(a.steps)) as Step[]) : [];
  const stmts = [
    db.prepare(`UPDATE email_automations SET ${done ? "approval_status = 'Approved', approved_rev = content_rev," : ''} updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ? AND approval_status = 'In review'`).bind(nowIso(), a.id, v.rev),
    record(db, a, 'approved', me.id, roles.join('+'), v.comment),
  ];
  if (done) stmts.push(db.prepare('INSERT OR REPLACE INTO email_automation_versions (automation_id, rev, trigger, steps, approved_at) VALUES (?, ?, ?, ?, ?)').bind(a.id, a.content_rev, a.trigger, JSON.stringify(steps), nowIso()));
  const [r] = await db.batch(stmts);
  assertUpdated(r, 'This automation');
  await audit(c, roles.includes('licensee') ? 'Approved email automation (lawyer)' : 'Approved email automation', String(a.name));
  return c.json({ ok: true, approved: done, waitingFor: done ? '' : !all.includes('reviewer') ? 'a reviewer' : 'a lawyer' });
});

emailAutomations.post('/automations/:id/:action{request-changes|withdraw}', async c => {
  const action = c.req.param('action');
  const v = await body(c, z.object({ rev, comment: action === 'request-changes' ? z.string().trim().min(3, 'is required: say what needs to change').max(1000) : text(1000) }));
  const { a, brand } = await load(c, c.req.param('id'));
  if (a.status === 'Active') fail(409, 'Pause the automation first.');
  const db = c.env.DB, me = c.get('member'), sRow = await senderRow(db, brand.id);
  const isAuthor = me.id === a.created_by || me.id === a.edited_by;
  if (action === 'request-changes') {
    if (a.approval_status !== 'In review') fail(409, 'This automation isn’t waiting for review.');
    if (!(!isAuthor && (await canReview(c, brand))) && !(needsLicensee(sRow, brand) && isLicensee(me, brand))) fail(403, 'Only reviewers can ask for changes.');
  } else {
    if (!['In review', 'Approved'].includes(String(a.approval_status))) fail(409, 'This automation isn’t in review or approved.');
    if (!isAuthor && !(await canSend(c)) && !(await canReview(c, brand))) fail(403, 'Only the author, reviewers or managers can withdraw it.');
  }
  const [r] = await db.batch([
    db.prepare('UPDATE email_automations SET approval_status = ?, approved_rev = NULL, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?')
      .bind(action === 'request-changes' ? 'Changes requested' : 'Not submitted', nowIso(), a.id, v.rev),
    record(db, a, action === 'request-changes' ? 'changes_requested' : 'withdrawn', me.id, isAuthor ? 'author' : 'reviewer', v.comment),
  ]);
  assertUpdated(r, 'This automation');
  await audit(c, action === 'request-changes' ? 'Asked for changes to email automation' : 'Withdrew email automation from review', String(a.name));
  return c.json({ ok: true });
});

/* ---------------- Running ---------------- */
emailAutomations.post('/automations/:id/:action{activate|pause|archive}', async c => {
  const action = c.req.param('action');
  if (!(await canSend(c))) fail(403, 'Only administrators and marketing managers can switch automations on or off.');
  const v = await body(c, z.object({ rev }));
  const { a, brand } = await load(c, c.req.param('id'));
  const db = c.env.DB, t = nowIso();
  if (action === 'activate') {
    if (a.status === 'Active') fail(409, 'This automation is already on.');
    if (a.status === 'Archived') fail(409, 'This automation is archived.');
    if (a.approval_status !== 'Approved' || Number(a.approved_rev) !== Number(a.content_rev)) fail(409, 'This version of the automation hasn’t been approved.');
    if (brand.status !== 'Active') fail(409, 'The brand isn’t active for email yet.');
    const s = await senderRow(db, brand.id);
    if (!s || s.identity_status !== 'Verified') fail(409, 'The brand’s sending domain isn’t verified yet.');
    // People qualify from now on: anyone who met the trigger while it was off isn't started late.
    assertUpdated(await db.prepare("UPDATE email_automations SET status = 'Active', activated_at = ?, pause_reason = '', updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?").bind(t, t, a.id, v.rev).run(), 'This automation');
    // Its emails paused with it go back to sending (still checked for bounces and complaints).
    await db.prepare("UPDATE mailings SET status = 'Sending', pause_reason = '', updated_at = ? WHERE automation_id = ? AND status = 'Paused' AND EXISTS (SELECT 1 FROM mailing_recipients r WHERE r.mailing_id = mailings.id AND r.status = 'Queued')").bind(t, a.id).run();
    await audit(c, 'Switched on email automation', String(a.name));
  } else if (action === 'pause') {
    if (a.status !== 'Active') fail(409, 'This automation isn’t on.');
    assertUpdated(await db.prepare("UPDATE email_automations SET status = 'Paused', pause_reason = 'Paused by staff', updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?").bind(t, a.id, v.rev).run(), 'This automation');
    // Messages already queued wait too.
    await db.prepare("UPDATE mailings SET status = 'Paused', pause_reason = 'Paused: the automation is paused', updated_at = ? WHERE automation_id = ? AND status = 'Sending'").bind(t, a.id).run();
    await audit(c, 'Paused email automation', String(a.name));
  } else {
    if (a.status === 'Active') fail(409, 'Pause the automation first.');
    assertUpdated(await db.prepare("UPDATE email_automations SET status = 'Archived', updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?").bind(t, a.id, v.rev).run(), 'This automation');
    await stopRuns(db, { automationId: String(a.id) }, 'Stopped: automation archived');
    await audit(c, 'Archived email automation', String(a.name));
  }
  return c.json({ ok: true });
});

emailAutomations.post('/automations/:id/runs/:runId/stop', async c => {
  const { a } = await load(c, c.req.param('id'));
  const name = c.get('member').name;
  await stopRuns(c.env.DB, { automationId: String(a.id), runId: c.req.param('runId') }, `Stopped by ${name}`);
  await audit(c, 'Stopped one person in an email automation', String(a.name));
  return c.json({ ok: true });
});
