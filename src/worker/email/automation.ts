import { z } from 'zod';
import { FIELD_KEY } from '../../shared/email';
import { addDays, nyDate } from '../../shared/time';
import type { Env } from '../env';
import { newId } from '../util';
import { brandBreaker, breakerText } from './platform';

/**
 * Automations: a trigger starts a person on a list of steps (wait, send, branch, tag, task).
 * Each send step goes through its own mailing, so every message passes the full send-time gate, the daily limit and
 * the frequency cap, and is reported like any mailing. People qualify only from the moment the automation is switched on.
 */

/* ---------------- Definitions ---------------- */
const id = z.string().min(1).max(64);
const tagName = z.string().trim().min(1, 'is required').max(60);
export const triggerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('subscribed') }),
  z.object({ type: z.literal('tag_added'), tag: tagName }),
  z.object({ type: z.literal('form_submitted'), formId: id }),
  z.object({ type: z.literal('clicked'), mailingId: z.string().max(64).default('') }),
  z.object({ type: z.literal('date_field'), field: z.string().regex(FIELD_KEY), offsetDays: z.number().int().min(-365).max(365) }),
]);
export const stepSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('wait'), days: z.number().int().min(1, 'must be at least 1 day').max(365) }),
  z.object({
    type: z.literal('send'), templateId: id, subject: z.string().trim().min(1, 'is required').max(200), preheader: z.string().trim().max(200).default(''),
    templateVersion: z.number().int().positive().optional(),
  }),
  z.object({ type: z.literal('branch'), if: z.enum(['clicked', 'not_clicked']), else: z.union([z.literal('end'), z.number().int().min(0).max(49)]) }),
  z.object({ type: z.literal('tag'), action: z.enum(['add', 'remove']), tag: tagName }),
  z.object({ type: z.literal('task'), title: z.string().trim().min(1, 'is required').max(200), assigneeId: z.string().max(64).nullable().default(null), dueDays: z.number().int().min(0).max(90).default(2) }),
]);
export const stepsSchema = z.array(stepSchema).min(1, 'needs at least one step').max(50).superRefine((steps, ctx) => {
  if (!steps.some(s => s.type === 'send')) ctx.addIssue({ code: 'custom', message: 'needs at least one email' });
  steps.forEach((s, i) => {
    if (s.type === 'branch' && s.else !== 'end' && (s.else >= steps.length || s.else === i)) ctx.addIssue({ code: 'custom', message: `step ${i + 1} jumps to a step that doesn’t exist` });
  });
});
export type Trigger = z.infer<typeof triggerSchema>;
export type Step = z.infer<typeof stepSchema>;

const FREQUENCY_SKIP = 'Emailed by this brand too recently';
/** Days a send step waits for the frequency cap before the person leaves. */
export const MAX_WAIT_DAYS = 14;
const ENROL_LIMIT = 2000, ADVANCE_LIMIT = 500;

/* ---------------- Engine ---------------- */
type Run = { id: string; automation_id: string; rev: number; subscriber_id: string; cycle: string; step: number; next_at: string | null; recipient_id: string | null; tries: number; started_at: string };
type Auto = { id: string; brand: string; name: string; status: string; activated_at: string; created_by: string | null; relevance: string };

const enrolQuery = (t: Trigger): { sql: string; args: unknown[]; cycle: string } | null => {
  switch (t.type) {
    case 'subscribed': return { sql: "SELECT DISTINCT l.subscriber_id AS sid, '' AS cycle FROM consent_log l WHERE l.brand = ?1 AND l.change IN ('subscribed', 'resubscribed') AND l.at >= ?2", args: [], cycle: '' };
    case 'tag_added': return { sql: "SELECT DISTINCT st.subscriber_id AS sid, '' AS cycle FROM email_subscriber_tags st JOIN email_tags g ON g.id = st.tag_id WHERE g.brand = ?1 AND st.added_at >= ?2 AND g.name = ?3", args: [t.tag], cycle: '' };
    case 'form_submitted': return { sql: "SELECT DISTINCT s.id AS sid, '' AS cycle FROM email_pending_optins o JOIN email_forms f ON f.id = o.form_id JOIN subscribers s ON s.email = o.email WHERE f.brand = ?1 AND o.confirmed_at >= ?2 AND o.form_id = ?3", args: [t.formId], cycle: '' };
    case 'clicked': return {
      sql: `SELECT DISTINCT r.subscriber_id AS sid, '' AS cycle FROM mailing_recipients r JOIN mailings m ON m.id = r.mailing_id
        WHERE m.brand = ?1 AND r.first_click_at >= ?2 AND m.automation_id IS NULL AND (?3 = '' OR m.id = ?3)`, args: [t.mailingId], cycle: '',
    };
    case 'date_field': return null;
  }
};

/** Starts people who met the trigger since the automation was switched on. */
async function enrol(env: Env, a: Auto, rev: number, trigger: Trigger, now: Date) {
  const db = env.DB, stamp = now.toISOString();
  let sql: string, args: unknown[];
  if (trigger.type === 'date_field') {
    // The date in the field, moved by the offset, is today (Toronto). The date is kept so it can run again next year.
    const today = nyDate(now);
    if (today < nyDate(new Date(a.activated_at))) return 0;
    sql = `SELECT s.id AS sid, json_extract(s.custom, ?3) AS cycle FROM subscriptions sub JOIN subscribers s ON s.id = sub.subscriber_id
      WHERE sub.brand = ?1 AND sub.status = 'Subscribed' AND date(json_extract(s.custom, ?3), ?4) = ?5 AND ?2 <> ''`;
    // offsetDays −30 means 30 days before the date: the date moved back 30 days is today.
    args = [`$.${trigger.field}`, `${trigger.offsetDays >= 0 ? '+' : ''}${trigger.offsetDays} days`, today];
  } else {
    const q = enrolQuery(trigger)!;
    sql = q.sql; args = q.args;
  }
  const r = await db.prepare(`INSERT OR IGNORE INTO email_automation_runs (id, automation_id, rev, subscriber_id, cycle, step, next_at, status, started_at)
    SELECT lower(hex(randomblob(16))), ?${args.length + 3}, ?${args.length + 4}, x.sid, COALESCE(x.cycle, ''), 0, ?${args.length + 5}, 'Active', ?${args.length + 5}
    FROM (${sql} LIMIT ${ENROL_LIMIT}) x WHERE EXISTS (SELECT 1 FROM subscriptions s2 WHERE s2.subscriber_id = x.sid AND s2.brand = ?1 AND s2.status = 'Subscribed')`)
    .bind(a.brand, a.activated_at, ...args, a.id, rev, stamp).run();
  return r.meta.changes ?? 0;
}

/** The mailing a send step of one approved version goes out through; made the first time it's needed. */
async function stepMailing(env: Env, a: Auto, rev: number, index: number, s: Extract<Step, { type: 'send' }>, cycle: string) {
  const db = env.DB;
  const have = await db.prepare('SELECT mailing_id FROM email_automation_mailings WHERE automation_id = ? AND rev = ? AND step = ? AND cycle = ?').bind(a.id, rev, index, cycle).first<{ mailing_id: string }>();
  if (have) return have.mailing_id;
  const v = await db.prepare('SELECT blocks FROM email_template_versions WHERE template_id = ? AND version = ?').bind(s.templateId, s.templateVersion ?? 0).first<{ blocks: string }>();
  if (!v) return null;
  const mid = newId(), t = new Date().toISOString();
  const n = (JSON.parse((await db.prepare('SELECT steps FROM email_automation_versions WHERE automation_id = ? AND rev = ?').bind(a.id, rev).first<{ steps: string }>())?.steps ?? '[]') as Step[])
    .slice(0, index + 1).filter(x => x.type === 'send').length;
  await db.batch([
    db.prepare(`INSERT INTO mailings (id, brand, name, subject, preheader, format, body, status, template_id, blocks, audience, relevance, purpose, content_rev, approval_status, approved_rev,
        automation_id, created_by, edited_by, created_at, updated_at, started_at)
      VALUES (?, ?, ?, ?, ?, 'markdown', '', 'Sent', ?, ?, '{"all":false}', ?, 'marketing', 1, 'Approved', 1, ?, ?, ?, ?, ?, ?)`)
      .bind(mid, a.brand, `${a.name} · email ${n}${rev > 1 ? ` (version ${rev})` : ''}${cycle ? ` · ${cycle}` : ''}`.slice(0, 200), s.subject, s.preheader, s.templateId, v.blocks, a.relevance, a.id, a.created_by, a.created_by, t, t, t),
    db.prepare('INSERT OR IGNORE INTO email_automation_mailings (automation_id, rev, step, cycle, mailing_id) VALUES (?, ?, ?, ?, ?)').bind(a.id, rev, index, cycle, mid),
  ]);
  return (await db.prepare('SELECT mailing_id FROM email_automation_mailings WHERE automation_id = ? AND rev = ? AND step = ? AND cycle = ?').bind(a.id, rev, index, cycle).first<{ mailing_id: string }>())!.mailing_id;
}

async function addTask(env: Env, a: Auto, run: Run, s: Extract<Step, { type: 'task' }>, now: Date) {
  const db = env.DB, t = now.toISOString();
  const who = await db.prepare('SELECT email, first_name, last_name FROM subscribers WHERE id = ?').bind(run.subscriber_id).first<Record<string, string>>();
  const mc = await db.prepare('SELECT mc_brand_id FROM email_brands WHERE id = ?').bind(a.brand).first<{ mc_brand_id: string | null }>();
  const name = [who?.first_name, who?.last_name].filter(Boolean).join(' ') || who?.email || 'contact';
  const assignee = s.assigneeId && (await db.prepare("SELECT id FROM members WHERE id = ? AND active = 1").bind(s.assigneeId).first()) ? s.assigneeId : null;
  await db.prepare(`INSERT INTO mc_tasks (id, title, brand_id, assignee_id, priority, due_date, state, required, notes, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'Normal', ?, 'Ready', 1, ?, NULL, ?, ?)`)
    .bind(newId(), `${s.title}: ${name}`.slice(0, 300), mc?.mc_brand_id ?? null, assignee, addDays(nyDate(now), s.dueDays),
      `From the email automation “${a.name}”. Contact: ${who?.email ?? ''}`, t, t).run();
}

async function setTag(env: Env, brand: string, sid: string, s: Extract<Step, { type: 'tag' }>) {
  const db = env.DB, t = new Date().toISOString();
  if (s.action === 'add') await db.batch([
    db.prepare('INSERT OR IGNORE INTO email_tags (id, brand, name, created_at) VALUES (lower(hex(randomblob(16))), ?, ?, ?)').bind(brand, s.tag, t),
    db.prepare('INSERT OR IGNORE INTO email_subscriber_tags (tag_id, subscriber_id, added_at) SELECT id, ?, ? FROM email_tags WHERE brand = ? AND name = ?').bind(sid, t, brand, s.tag),
  ]);
  else await db.prepare('DELETE FROM email_subscriber_tags WHERE subscriber_id = ? AND tag_id IN (SELECT id FROM email_tags WHERE brand = ? AND name = ?)').bind(sid, brand, s.tag).run();
}

/** Moves one person on as far as they can go now. */
async function advance(env: Env, a: Auto, run: Run, steps: Step[], now: Date) {
  const db = env.DB, stamp = now.toISOString();
  const later = (min: number) => new Date(now.getTime() + min * 60_000).toISOString();
  let { step, recipient_id: rid, tries } = run;
  let next: string | null = null, status = 'Active', outcome = '';
  for (let guard = 0; guard < 60; guard++) {
    if (rid) {
      const r = await db.prepare('SELECT status, skip_reason, error FROM mailing_recipients WHERE id = ?').bind(rid).first<{ status: string; skip_reason: string; error: string }>();
      if (!r) { rid = null; continue; }
      if (r.status === 'Queued' || r.status === 'Sending') { next = later(10); break; }
      rid = null;
      if (r.status === 'Sent') { step++; tries = 0; continue; }
      if (r.status === 'Skipped' && r.skip_reason === FREQUENCY_SKIP && tries < MAX_WAIT_DAYS) { tries++; next = later(24 * 60); break; }
      status = r.status === 'Skipped' ? 'Left' : 'Stopped';
      outcome = r.status === 'Skipped' ? (r.skip_reason === FREQUENCY_SKIP ? `Left: still emailed too recently after ${MAX_WAIT_DAYS} days` : `Left: ${r.skip_reason}`) : `Stopped: couldn’t send (${r.error.slice(0, 120)})`;
      break;
    }
    if (step >= steps.length) { status = 'Completed'; outcome = 'Finished every step'; break; }
    const s = steps[step];
    if (s.type === 'wait') { step++; next = later(s.days * 1440); break; }
    if (s.type === 'tag') { await setTag(env, a.brand, run.subscriber_id, s); step++; continue; }
    if (s.type === 'task') { await addTask(env, a, run, s, now); step++; continue; }
    if (s.type === 'branch') {
      const clicked = !!(await db.prepare(`SELECT 1 FROM mailing_recipients r JOIN email_automation_mailings am ON am.mailing_id = r.mailing_id
        WHERE am.automation_id = ? AND r.subscriber_id = ? AND r.first_click_at IS NOT NULL AND r.sent_at >= ? LIMIT 1`).bind(a.id, run.subscriber_id, run.started_at).first());
      if (clicked === (s.if === 'clicked')) { step++; continue; }
      if (s.else === 'end') { status = 'Completed'; outcome = `Ended at step ${step + 1} (${s.if === 'clicked' ? 'didn’t click' : 'clicked'})`; break; }
      step = s.else; continue;
    }
    // Send: queue the message on the step's mailing; the scheduler sends it through the gate.
    const mid = await stepMailing(env, a, run.rev, step, s, run.cycle.slice(0, 4));
    if (!mid) { status = 'Stopped'; outcome = 'Stopped: the email template version is missing'; break; }
    const sub = await db.prepare('SELECT email FROM subscribers WHERE id = ?').bind(run.subscriber_id).first<{ email: string }>();
    await db.batch([
      // One message per person per step mailing: a message held back (frequency cap) or failed is queued again; one already sent stays sent.
      db.prepare(`INSERT INTO mailing_recipients (id, mailing_id, subscriber_id, email, status) VALUES (?, ?, ?, ?, 'Queued')
        ON CONFLICT (mailing_id, subscriber_id) DO UPDATE SET status = 'Queued', skip_reason = '', error = '', claim = NULL WHERE status IN ('Skipped', 'Failed')`)
        .bind(newId(), mid, run.subscriber_id, String(sub?.email ?? '').toLowerCase()),
      // A step mailing paused for a sender problem is retried; one paused for bounces or complaints stays paused.
      db.prepare(`UPDATE mailings SET status = 'Sending', finished_at = NULL, pause_reason = '', recipient_count = recipient_count + 1, eligible_count = COALESCE(eligible_count, 0) + 1, updated_at = ?
        WHERE id = ? AND (status = 'Sent' OR (status = 'Paused' AND pause_reason NOT LIKE 'Paused automatically%'))`).bind(stamp, mid),
    ]);
    rid = (await db.prepare('SELECT id FROM mailing_recipients WHERE mailing_id = ? AND subscriber_id = ?').bind(mid, run.subscriber_id).first<{ id: string }>())!.id;
    next = later(2);
    break;
  }
  await db.prepare(`UPDATE email_automation_runs SET step = ?, recipient_id = ?, tries = ?, next_at = ?, status = ?, outcome = ?, ended_at = ? WHERE id = ? AND status = 'Active'`)
    .bind(step, rid, tries, status === 'Active' ? next : null, status, outcome, status === 'Active' ? null : stamp, run.id).run();
}

/** One automation pass; runs every minute from the scheduler. */
export async function runAutomations(env: Env, now = new Date()) {
  const db = env.DB, stamp = now.toISOString();
  // Leaving: anyone who unsubscribed from the brand stops at once.
  await db.prepare(`UPDATE email_automation_runs SET status = 'Left', outcome = 'Left: unsubscribed', ended_at = ?, next_at = NULL
    WHERE status = 'Active' AND NOT EXISTS (SELECT 1 FROM subscriptions s JOIN email_automations a ON a.id = email_automation_runs.automation_id
      WHERE s.subscriber_id = email_automation_runs.subscriber_id AND s.brand = a.brand AND s.status = 'Subscribed')`).bind(stamp).run();
  const { results: autos } = await db.prepare("SELECT id, brand, name, status, activated_at, created_by, relevance, approved_rev FROM email_automations WHERE status = 'Active'").all<Auto & { approved_rev: number }>();
  let started = 0, moved = 0;
  for (const a of autos) {
    // Spam complaints over the brand's limit pause the automation until someone looks at it.
    const b = await brandBreaker(db, a.brand, now);
    if (b.tripped) {
      await db.prepare("UPDATE email_automations SET status = 'Paused', pause_reason = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND status = 'Active'").bind(`Paused automatically: ${breakerText(b)}`, stamp, a.id).run();
      continue;
    }
    const v = await db.prepare('SELECT trigger, steps FROM email_automation_versions WHERE automation_id = ? AND rev = ?').bind(a.id, a.approved_rev).first<{ trigger: string; steps: string }>();
    if (!v) continue;
    started += await enrol(env, a, a.approved_rev, JSON.parse(v.trigger) as Trigger, now);
    const versions = new Map<number, Step[]>();
    const { results: runs } = await db.prepare("SELECT * FROM email_automation_runs WHERE automation_id = ? AND status = 'Active' AND (next_at IS NULL OR next_at <= ?) ORDER BY next_at LIMIT ?")
      .bind(a.id, stamp, ADVANCE_LIMIT).all<Run>();
    for (const r of runs) {
      if (!versions.has(r.rev)) {
        const x = await db.prepare('SELECT steps FROM email_automation_versions WHERE automation_id = ? AND rev = ?').bind(a.id, r.rev).first<{ steps: string }>();
        versions.set(r.rev, x ? (JSON.parse(x.steps) as Step[]) : []);
      }
      try { await advance(env, a, r, versions.get(r.rev)!, now); moved++; } catch (e) { console.error('Automation step failed', a.id, r.id, e); }
    }
  }
  return { started, moved };
}

/** Stops everyone still part-way through (archiving, or one person stopped by staff), and withdraws their queued messages. */
export async function stopRuns(db: D1Database, where: { automationId: string; runId?: string }, outcome: string) {
  const t = new Date().toISOString();
  const cond = where.runId ? 'id = ?2 AND automation_id = ?1' : 'automation_id = ?1';
  const args = where.runId ? [where.automationId, where.runId] : [where.automationId];
  await db.batch([
    db.prepare(`UPDATE mailing_recipients SET status = 'Skipped', skip_reason = 'Automation stopped', error = 'Automation stopped', claim = NULL
      WHERE status = 'Queued' AND id IN (SELECT recipient_id FROM email_automation_runs WHERE ${cond} AND status = 'Active' AND recipient_id IS NOT NULL)`).bind(...args),
    db.prepare(`UPDATE email_automation_runs SET status = 'Stopped', outcome = ?${args.length + 1}, ended_at = ?${args.length + 2}, next_at = NULL WHERE ${cond} AND status = 'Active'`).bind(...args, outcome, t),
  ]);
}
