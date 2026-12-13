import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { checkMailing, renderEmail, type Block } from '../../shared/email';
import { nyDate } from '../../shared/time';
import { loadBrands, requireBrand, canUseBrand, type BrandRow } from '../email/consent';
import { AUDIENCE_FROM, Params, audienceSchema, audienceSummary, compileRule, ruleSchema, segmentLoader, type Rule } from '../email/gate';
import { preferencesUrl, providerReady, sendRaw, unsubscribeMailto, unsubscribeUrl } from '../email/mail';
import { brandBreaker, breakerText } from '../email/platform';
import { contentOf, mailingProblem, runScheduler, senderFromRow } from '../email/scheduler';
import type { AppEnv } from '../env';
import { isOwner, requireAdmin, requireDivision } from '../policy';
import { assertUpdated, audit, body, fail, newId, nowIso, rev, rowsToApi, text, toApi } from '../util';
import { canReview, canSend, isLicensee } from './email';

/**
 * Segments, block templates and mailings. A mailing goes Draft → In review → Approved → Scheduled/Sending → Sent.
 * The reviewer can't be its author, JD Law mailings also need a lawyer's approval, and any edit after approval
 * needs approving again. Sending re-checks every recipient against the consent gate (gate.ts).
 */
export const emailCampaigns = new Hono<AppEnv>();
emailCampaigns.use('*', async (c, next) => { requireDivision(c, 'marketing'); await next(); });
const today = () => nyDate();

/* ---------------- Segments ---------------- */
async function checkRules(db: D1Database, brand: string, rules: Rule, selfId = '') {
  const load = await segmentLoader(db, brand);
  // Compiling proves the rules are valid (fields, operators, segments of this brand, no loops).
  compileRule(rules, { p: new Params(), brand, loadSegment: id => (id === selfId ? rules : load(id)), depth: 0, seen: new Set(selfId ? [selfId] : []), leaves: { n: 0 } });
}
async function segmentCount(db: D1Database, brand: string, rules: Rule) {
  const p = new Params();
  const brandP = p.add(brand);
  const cond = compileRule(rules, { p, brand, loadSegment: await segmentLoader(db, brand), depth: 0, seen: new Set(), leaves: { n: 0 } });
  const r = await db.prepare(`SELECT COUNT(*) AS matched, SUM(sub.status = 'Subscribed') AS subscribed, SUM(sub.status = 'Subscribed' AND sub.consent_review = 'Needs review') AS needs_review
    ${AUDIENCE_FROM} WHERE sub.brand = ${brandP} AND ${cond}`).bind(...p.values).first<{ matched: number; subscribed: number | null; needs_review: number | null }>();
  const sample = await db.prepare(`SELECT s.email ${AUDIENCE_FROM} WHERE sub.brand = ${brandP} AND ${cond} ORDER BY s.email LIMIT 10`).bind(...p.values).all<{ email: string }>();
  return { matched: Number(r?.matched ?? 0), subscribed: Number(r?.subscribed ?? 0), needsReview: Number(r?.needs_review ?? 0), sample: sample.results.map(x => x.email) };
}

emailCampaigns.get('/segments', async c => {
  const b = await requireBrand(c, c.req.query('brand') || '');
  const { results } = await c.env.DB.prepare('SELECT g.*, m.name AS created_by_name FROM email_segments g LEFT JOIN members m ON m.id = g.created_by WHERE g.brand = ? ORDER BY g.name').bind(b.id).all<Record<string, unknown>>();
  return c.json({ segments: results.map(r => ({ ...toApi<Record<string, unknown>>(r), rules: JSON.parse(String(r.rules)) })) });
});
emailCampaigns.post('/segments/preview', async c => {
  const v = await body(c, z.object({ brand: z.string(), rules: ruleSchema }));
  const b = await requireBrand(c, v.brand);
  return c.json(await segmentCount(c.env.DB, b.id, v.rules));
});
const segmentInput = z.object({ name: z.string().trim().min(1, 'is required').max(150), rules: ruleSchema });
emailCampaigns.post('/segments', async c => {
  const v = await body(c, segmentInput.extend({ brand: z.string() }));
  const b = await requireBrand(c, v.brand);
  await checkRules(c.env.DB, b.id, v.rules);
  const id = newId(), t = nowIso();
  await c.env.DB.prepare('INSERT INTO email_segments (id, brand, name, rules, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, b.id, v.name, JSON.stringify(v.rules), c.get('member').id, t, t).run();
  await audit(c, 'Created email segment', `${b.id}: ${v.name}`);
  return c.json({ id }, 201);
});
async function loadSegment(c: Context<AppEnv>, id: string) {
  const g = await c.env.DB.prepare('SELECT * FROM email_segments WHERE id = ?').bind(id).first<Record<string, string>>();
  if (!g) fail(404, 'Segment not found.');
  await requireBrand(c, g!.brand);
  return g!;
}
emailCampaigns.put('/segments/:id', async c => {
  const v = await body(c, segmentInput.extend({ rev }));
  const g = await loadSegment(c, c.req.param('id'));
  await checkRules(c.env.DB, g.brand, v.rules, g.id);
  const r = await c.env.DB.prepare('UPDATE email_segments SET name = ?, rules = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?').bind(v.name, JSON.stringify(v.rules), nowIso(), g.id, v.rev).run();
  assertUpdated(r, 'This segment');
  await audit(c, 'Updated email segment', `${g.brand}: ${v.name}`);
  return c.json({ ok: true });
});
emailCampaigns.delete('/segments/:id', async c => {
  const g = await loadSegment(c, c.req.param('id'));
  const db = c.env.DB;
  const used = await db.prepare("SELECT name FROM mailings WHERE brand = ? AND status IN ('Draft', 'Scheduled', 'Sending', 'Paused') AND EXISTS (SELECT 1 FROM json_tree(audience) WHERE value = ?) LIMIT 1").bind(g.brand, g.id).first<{ name: string }>();
  if (used) fail(409, `The mailing “${used.name}” uses this segment.`);
  const other = await db.prepare('SELECT name FROM email_segments WHERE brand = ? AND id <> ? AND EXISTS (SELECT 1 FROM json_tree(rules) WHERE value = ?) LIMIT 1').bind(g.brand, g.id, g.id).first<{ name: string }>();
  if (other) fail(409, `The segment “${other.name}” uses this segment.`);
  await db.prepare('DELETE FROM email_segments WHERE id = ?').bind(g.id).run();
  await audit(c, 'Deleted email segment', `${g.brand}: ${g.name}`);
  return c.json({ ok: true });
});

/* ---------------- Templates ---------------- */
const blockSchema: z.ZodType<Block> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('heading'), text: z.string().max(300), level: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional() }),
  z.object({ type: z.literal('text'), md: z.string().max(20_000) }),
  z.object({ type: z.literal('image'), url: z.string().max(1000), alt: z.string().max(300), link: z.string().max(1000).optional(), width: z.number().int().min(40).max(600).optional() }),
  z.object({ type: z.literal('button'), text: z.string().max(100), url: z.string().max(1000) }),
  z.object({ type: z.literal('divider') }),
  z.object({ type: z.literal('spacer'), height: z.number().int().min(4).max(80).optional() }),
]) as z.ZodType<Block>;
const blocksSchema = z.array(blockSchema).max(60);

async function templateBrandOk(c: Context<AppEnv>, brand: string | null) {
  if (brand) await requireBrand(c, brand);
  else requireAdmin(c); // shared layouts are for administrators
}
emailCampaigns.get('/templates', async c => {
  const m = c.get('member'), brands = await loadBrands(c.env.DB);
  const { results } = await c.env.DB.prepare("SELECT t.id, t.number, t.brand, t.name, t.status, t.version, t.updated_at, t.rev, t.approved_at, a.name AS approved_by_name FROM email_templates t LEFT JOIN members a ON a.id = t.approved_by WHERE t.status <> 'Archived' ORDER BY t.name").all<Record<string, unknown>>();
  return c.json({ templates: rowsToApi(results.filter(r => !r.brand || brands.some(b => b.id === r.brand && canUseBrand(m, b)))) });
});
async function loadTemplate(c: Context<AppEnv>, id: string) {
  const t = await c.env.DB.prepare('SELECT * FROM email_templates WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!t) fail(404, 'Template not found.');
  if (t!.brand) await requireBrand(c, String(t!.brand));
  return t!;
}
emailCampaigns.get('/templates/:id', async c => {
  const t = await loadTemplate(c, c.req.param('id'));
  const { results } = await c.env.DB.prepare('SELECT v.version, v.saved_at, m.name AS saved_by_name FROM email_template_versions v LEFT JOIN members m ON m.id = v.saved_by WHERE v.template_id = ? ORDER BY v.version DESC LIMIT 30').bind(t.id).all();
  return c.json({ template: { ...toApi<Record<string, unknown>>(t), blocks: JSON.parse(String(t.blocks)) }, versions: rowsToApi(results) });
});
emailCampaigns.post('/templates', async c => {
  const v = await body(c, z.object({ brand: z.string().nullable().default(null), name: z.string().trim().min(1, 'is required').max(150), blocks: blocksSchema }));
  await templateBrandOk(c, v.brand);
  const id = newId(), t = nowIso(), me = c.get('member').id, json = JSON.stringify(v.blocks);
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO email_templates (id, brand, name, blocks, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, v.brand, v.name, json, me, t, t),
    c.env.DB.prepare('INSERT INTO email_template_versions (template_id, version, blocks, saved_by, saved_at) VALUES (?, 1, ?, ?, ?)').bind(id, json, me, t),
  ]);
  await audit(c, 'Created email template', v.name);
  return c.json({ id }, 201);
});
emailCampaigns.put('/templates/:id', async c => {
  const v = await body(c, z.object({ name: z.string().trim().min(1, 'is required').max(150), blocks: blocksSchema, rev }));
  const tp = await loadTemplate(c, c.req.param('id'));
  if (!tp.brand) requireAdmin(c);
  const t = nowIso(), me = c.get('member').id, json = JSON.stringify(v.blocks), version = Number(tp.version) + 1;
  // Saving a new version takes away the approval.
  const [r] = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE email_templates SET name = ?, blocks = ?, version = ?, status = 'Draft', approved_by = NULL, approved_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?").bind(v.name, json, version, t, tp.id, v.rev),
    c.env.DB.prepare('INSERT INTO email_template_versions (template_id, version, blocks, saved_by, saved_at) SELECT ?, ?, ?, ?, ? WHERE changes() > 0').bind(tp.id, version, json, me, t),
  ]);
  assertUpdated(r, 'This template');
  return c.json({ ok: true });
});
/** Bring back an earlier version: saved as a new version that needs approving again. */
emailCampaigns.post('/templates/:id/restore', async c => {
  const v = await body(c, z.object({ version: z.number().int().min(1), rev }));
  const tp = await loadTemplate(c, c.req.param('id'));
  if (!tp.brand) requireAdmin(c);
  const db = c.env.DB, old = await db.prepare('SELECT blocks FROM email_template_versions WHERE template_id = ? AND version = ?').bind(tp.id, v.version).first<{ blocks: string }>();
  if (!old) fail(404, 'That version doesn’t exist.');
  const t = nowIso(), version = Number(tp.version) + 1;
  const [r] = await db.batch([
    db.prepare("UPDATE email_templates SET blocks = ?, version = ?, status = 'Draft', approved_by = NULL, approved_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?").bind(old!.blocks, version, t, tp.id, v.rev),
    db.prepare('INSERT INTO email_template_versions (template_id, version, blocks, saved_by, saved_at) SELECT ?, ?, ?, ?, ? WHERE changes() > 0').bind(tp.id, version, old!.blocks, c.get('member').id, t),
  ]);
  assertUpdated(r, 'This template');
  await audit(c, 'Restored email template version', `${tp.name}: version ${v.version} saved as ${version}`);
  return c.json({ ok: true, version });
});
emailCampaigns.post('/templates/:id/:action{approve|archive}', async c => {
  const v = await body(c, z.object({ rev }));
  const tp = await loadTemplate(c, c.req.param('id'));
  const action = c.req.param('action');
  if (action === 'approve') {
    const b = tp.brand ? (await loadBrands(c.env.DB)).find(x => x.id === tp.brand) : null;
    if (b ? !(await canReview(c, b)) : !(await canSend(c))) fail(403, 'Only reviewers and marketing managers can approve templates.');
    if (tp.created_by === c.get('member').id) fail(403, 'Someone other than the author has to approve a template.');
  } else if (!tp.brand) requireAdmin(c);
  const r = await c.env.DB.prepare(`UPDATE email_templates SET status = ?, ${action === 'approve' ? 'approved_by = ?, approved_at = ?,' : ''} updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
    .bind(...(action === 'approve' ? ['Approved', c.get('member').id, nowIso()] : ['Archived']), nowIso(), tp.id, v.rev).run();
  assertUpdated(r, 'This template');
  await audit(c, action === 'approve' ? 'Approved email template' : 'Archived email template', String(tp.name));
  return c.json({ ok: true });
});

/* ---------------- Mailings ---------------- */
const mailingInput = z.object({
  brand: z.string(), name: z.string().trim().min(1, 'is required').max(200), subject: text(200), preheader: text(200),
  format: z.enum(['markdown', 'html']).default('markdown'), body: z.string().max(200_000).default(''), blocks: blocksSchema.nullable().default(null),
  campaignId: z.string().min(1).nullable().default(null), audience: audienceSchema.default({ all: true }),
  relevance: z.array(z.string().trim().min(1).max(100)).max(30).default([]), purpose: z.enum(['marketing', 'service']).default('marketing'),
});
type MailingInput = z.infer<typeof mailingInput>;

async function loadMailing(c: Context<AppEnv>, id: string) {
  const r = await c.env.DB.prepare(`SELECT ml.*, m.name AS created_by_name, e.name AS edited_by_name, sb.name AS sent_by_name, ca.name AS campaign_name FROM mailings ml
    LEFT JOIN members m ON m.id = ml.created_by LEFT JOIN members e ON e.id = ml.edited_by LEFT JOIN members sb ON sb.id = ml.sent_by LEFT JOIN campaigns ca ON ca.id = ml.campaign_id WHERE ml.id = ?`)
    .bind(id).first<Record<string, unknown>>();
  const brand = r ? (await loadBrands(c.env.DB)).find(b => b.id === r.brand) : undefined;
  if (!r || !brand || !canUseBrand(c.get('member'), brand)) fail(404, 'Mailing not found.');
  // An automation's emails are changed, paused and approved on the automation.
  if (r!.automation_id && c.req.method !== 'GET') fail(409, 'This email is part of an automation. Change it on the automation.');
  return { m: r!, brand: brand! };
}
const loadSenderRow = (db: D1Database, brand: string) => db.prepare('SELECT * FROM email_senders WHERE brand = ?').bind(brand).first<Record<string, unknown>>();

async function validate(c: Context<AppEnv>, v: MailingInput, b: BrandRow) {
  const db = c.env.DB;
  if (v.campaignId) {
    const ca = await db.prepare('SELECT brand FROM campaigns WHERE id = ?').bind(v.campaignId).first<{ brand: string }>();
    if (!ca) fail(400, 'Choose an existing campaign.');
    if (ca!.brand !== b.campaignBrand) fail(400, 'That campaign belongs to another brand.');
  }
  const ids = async (table: string, list: string[]) => {
    if (!list.length) return;
    const { results } = await db.prepare(`SELECT id FROM ${table} WHERE brand = ? AND id IN (${list.map(() => '?').join(',')})`).bind(b.id, ...list).all<{ id: string }>();
    if (results.length !== new Set(list).size) fail(400, 'The audience uses a segment, tag or directory of another brand.');
  };
  await ids('email_segments', [...v.audience.segments, ...v.audience.exclude.segments]);
  await ids('email_tags', [...v.audience.tags, ...v.audience.exclude.tags]);
  await ids('email_directories', v.audience.directories);
}
const needsLicensee = (sender: Record<string, unknown> | null, b: BrandRow) => b.id === 'jdco' || !!Number(sender?.requires_licensee_approval ?? 0);

emailCampaigns.get('/mailings', async c => {
  const m = c.get('member'), brands = await loadBrands(c.env.DB);
  const { results } = await c.env.DB.prepare(`SELECT ml.id, ml.number, ml.brand, ml.name, ml.subject, ml.status, ml.approval_status, ml.scheduled_at, ml.started_at, ml.finished_at, ml.recipient_count, ml.blocked_count, ml.sent_count, ml.failed_count,
      ml.delivered_count, ml.click_count, ml.bounce_count, ml.complaint_count, ml.unsubscribe_count, ml.pause_reason, ml.updated_at, m.name AS created_by_name
    FROM mailings ml LEFT JOIN members m ON m.id = ml.created_by WHERE ml.automation_id IS NULL ORDER BY ml.updated_at DESC LIMIT 500`).all<Record<string, unknown>>();
  return c.json({ mailings: rowsToApi(results.filter(r => brands.some(b => b.id === r.brand && canUseBrand(m, b)))) });
});

emailCampaigns.get('/mailings/:id', async c => {
  const { m: r, brand } = await loadMailing(c, c.req.param('id'));
  const db = c.env.DB, sRow = await loadSenderRow(db, brand.id), sender = sRow ? senderFromRow(sRow, brand) : null;
  const [problems, queued, approvals] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT email, status, error, skip_reason, bounced, complained FROM mailing_recipients WHERE mailing_id = ? AND (status = 'Failed' OR bounced = 1 OR complained = 1) ORDER BY status LIMIT 100").bind(r.id),
    db.prepare("SELECT COUNT(*) AS n FROM mailing_recipients WHERE mailing_id = ? AND status IN ('Queued', 'Sending')").bind(r.id),
    db.prepare('SELECT a.*, m.name AS actor_name FROM mailing_approvals a LEFT JOIN members m ON m.id = a.actor_id WHERE a.mailing_id = ? ORDER BY a.at DESC LIMIT 50').bind(r.id),
  ]);
  const me = c.get('member'), draft = ['Draft', 'Scheduled'].includes(String(r.status));
  const summary = draft ? await audienceSummary(db, { id: String(r.id), brand: brand.id, audience: String(r.audience) }, today(), new Date(), brand.frequencyDays) : null;
  const isAuthor = me.id === r.created_by || me.id === r.edited_by;
  return c.json({
    mailing: { ...toApi<Record<string, unknown>>(r), blocks: r.blocks ? JSON.parse(String(r.blocks)) : null, audience: JSON.parse(String(r.audience)), relevance: JSON.parse(String(r.relevance)) },
    sender, checks: checkMailing(contentOf(r), sender), audience: summary ? summary.eligible : Number(r.recipient_count), audienceDetail: summary,
    remaining: Number(queued.results[0]?.n ?? 0), problems: rowsToApi(problems.results), approvals: rowsToApi(approvals.results), providerReady: providerReady(c.env),
    readiness: mailingProblem(r, brand, sRow), needsLicensee: needsLicensee(sRow, brand),
    breaker: draft ? { ...(await brandBreaker(db, brand.id)), overriddenAt: r.breaker_override_at ?? null, canOverride: isOwner(me) } : null,
    // An automation's emails are read-only here: they're changed and paused on the automation.
    can: r.automation_id ? { review: false, license: false, send: false } : { review: !isAuthor && (await canReview(c, brand)), license: needsLicensee(sRow, brand) && isLicensee(me, brand), send: await canSend(c) },
  });
});

emailCampaigns.post('/mailings', async c => {
  const v = await body(c, mailingInput.extend({ templateId: z.string().optional() }));
  const b = await requireBrand(c, v.brand);
  await validate(c, v, b);
  let blocks = v.blocks;
  if (v.templateId) {
    const tp = await c.env.DB.prepare("SELECT brand, blocks FROM email_templates WHERE id = ? AND status <> 'Archived'").bind(v.templateId).first<{ brand: string | null; blocks: string }>();
    if (!tp || (tp.brand && tp.brand !== b.id)) fail(400, 'Choose a template of this brand.');
    blocks = JSON.parse(tp!.blocks);
  }
  const id = newId(), t = nowIso(), me = c.get('member').id;
  await c.env.DB.prepare(`INSERT INTO mailings (id, brand, name, subject, preheader, format, body, blocks, template_id, campaign_id, audience, relevance, purpose, status, created_by, edited_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Draft', ?, ?, ?, ?)`)
    .bind(id, b.id, v.name, v.subject, v.preheader, v.format, v.body, blocks ? JSON.stringify(blocks) : null, v.templateId ?? null, v.campaignId, JSON.stringify(v.audience), JSON.stringify(v.relevance), v.purpose, me, me, t, t).run();
  await audit(c, 'Created mailing draft', v.name);
  return c.json({ id }, 201);
});

emailCampaigns.patch('/mailings/:id', async c => {
  const v = await body(c, mailingInput.extend({ rev }));
  const { m: r, brand } = await loadMailing(c, c.req.param('id'));
  if (v.brand !== brand.id) fail(400, 'A mailing can’t move to another brand. Duplicate it instead.');
  if (r.status !== 'Draft') fail(409, 'Only drafts can be edited. Unschedule it first.');
  await validate(c, v, brand);
  // Any edit takes away the approval: what is approved is exactly what is sent.
  const res = await c.env.DB.prepare(`UPDATE mailings SET name = ?, subject = ?, preheader = ?, format = ?, body = ?, blocks = ?, campaign_id = ?, audience = ?, relevance = ?, purpose = ?,
      content_rev = content_rev + 1, approval_status = 'Not submitted', approved_rev = NULL, pause_reason = '', edited_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ? AND status = 'Draft'`)
    .bind(v.name, v.subject, v.preheader, v.format, v.body, v.blocks ? JSON.stringify(v.blocks) : null, v.campaignId, JSON.stringify(v.audience), JSON.stringify(v.relevance), v.purpose,
      c.get('member').id, nowIso(), r.id, v.rev).run();
  assertUpdated(res, 'This mailing');
  if (r.approval_status !== 'Not submitted') await audit(c, 'Edited mailing; approval removed', String(r.name));
  return c.json({ ok: true });
});

emailCampaigns.post('/mailings/:id/duplicate', async c => {
  const { m: r } = await loadMailing(c, c.req.param('id'));
  const id = newId(), t = nowIso(), me = c.get('member').id;
  await c.env.DB.prepare(`INSERT INTO mailings (id, brand, name, subject, preheader, format, body, blocks, template_id, campaign_id, audience, relevance, purpose, status, created_by, edited_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Draft', ?, ?, ?, ?)`)
    .bind(id, r.brand, `${r.name} (copy)`, r.subject, r.preheader, r.format, r.body, r.blocks, r.template_id, r.campaign_id, r.audience, r.relevance, r.purpose, me, me, t, t).run();
  return c.json({ id }, 201);
});

/** Audience: how many can be emailed now and why the others can't. */
emailCampaigns.post('/mailings/:id/audience', async c => {
  const { m: r, brand } = await loadMailing(c, c.req.param('id'));
  return c.json(await audienceSummary(c.env.DB, { id: String(r.id), brand: brand.id, audience: String(r.audience) }, today(), new Date(), brand.frequencyDays));
});

/** Send the current draft to yourself only. Never counted in reports. */
emailCampaigns.post('/mailings/:id/test', async c => {
  const { m: r, brand } = await loadMailing(c, c.req.param('id'));
  const me = c.get('member'), sRow = await loadSenderRow(c.env.DB, brand.id), sender = sRow ? senderFromRow(sRow, brand) : null;
  const blocks = checkMailing(contentOf(r), sender).filter(x => x.level === 'block');
  if (blocks.length) fail(400, blocks[0].text);
  if (!providerReady(c.env)) fail(400, 'Email sending isn’t configured yet (see GO-LIVE.md, “Email sending”).');
  const [firstName, ...rest] = me.name.split(' ');
  const token = { subscriberId: 'test', brand: brand.id, mailingId: String(r.id) };
  const url = await unsubscribeUrl(c.env, token);
  const msg = renderEmail(sender!, contentOf(r), { email: me.email, firstName, lastName: rest.join(' '), company: '' }, { unsubscribe: url, preferences: await preferencesUrl(c.env, token) });
  const res = await sendRaw(c.env, { fromName: sender!.fromName, fromEmail: sender!.fromEmail, replyTo: sender!.replyTo, to: me.email, subject: `[Test] ${msg.subject}`, html: msg.html, text: msg.text,
    unsubscribeUrl: url, unsubscribeMailto: unsubscribeMailto(sender!), feedbackId: `test:${brand.id}:momentum`, configurationSet: String(sRow!.configuration_set || '') });
  if (!res.ok) fail(400, `The test didn’t send: ${res.error}`);
  return c.json({ ok: true, to: me.email });
});

/* ---------------- Approval ---------------- */
async function approvalsSinceSubmit(db: D1Database, mailingId: string, contentRev: number) {
  const { results } = await db.prepare('SELECT action, actor_id, role, at FROM mailing_approvals WHERE mailing_id = ? AND rev = ? ORDER BY at, rowid').bind(mailingId, contentRev).all<{ action: string; actor_id: string; role: string; at: string }>();
  const lastSubmit = results.map(a => a.action).lastIndexOf('submitted');
  return lastSubmit < 0 ? [] : results.slice(lastSubmit + 1).filter(a => a.action === 'approved');
}
const record = (db: D1Database, m: Record<string, unknown>, action: string, actor: string, role: string, comment: string) =>
  db.prepare('INSERT INTO mailing_approvals (id, mailing_id, rev, action, actor_id, role, comment, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(newId(), m.id, m.content_rev, action, actor, role, comment, nowIso());

emailCampaigns.post('/mailings/:id/submit', async c => {
  const v = await body(c, z.object({ rev, comment: text(1000) }));
  const { m: r, brand } = await loadMailing(c, c.req.param('id'));
  if (r.status !== 'Draft') fail(409, 'Only a draft can be sent for review.');
  if (!['Not submitted', 'Changes requested'].includes(String(r.approval_status))) fail(409, 'This mailing is already in review or approved.');
  const sRow = await loadSenderRow(c.env.DB, brand.id);
  const blocks = checkMailing(contentOf(r), sRow ? senderFromRow(sRow, brand) : null).filter(x => x.level === 'block');
  if (blocks.length) fail(400, `Fix this first: ${blocks[0].text}`);
  const db = c.env.DB, me = c.get('member').id;
  const [res] = await db.batch([
    db.prepare("UPDATE mailings SET approval_status = 'In review', updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ? AND status = 'Draft'").bind(nowIso(), r.id, v.rev),
    record(db, r, 'submitted', me, 'author', v.comment),
  ]);
  assertUpdated(res, 'This mailing');
  await audit(c, 'Sent mailing for review', String(r.name));
  return c.json({ ok: true });
});

emailCampaigns.post('/mailings/:id/approve', async c => {
  const v = await body(c, z.object({ rev, comment: text(1000) }));
  const { m: r, brand } = await loadMailing(c, c.req.param('id'));
  if (r.status !== 'Draft' || r.approval_status !== 'In review') fail(409, 'This mailing isn’t waiting for review.');
  const db = c.env.DB, me = c.get('member'), sRow = await loadSenderRow(db, brand.id);
  const isAuthor = me.id === r.created_by || me.id === r.edited_by;
  const licensee = needsLicensee(sRow, brand);
  const roles: string[] = [];
  if (!isAuthor && (await canReview(c, brand))) roles.push('reviewer');
  if (licensee && isLicensee(me, brand)) roles.push('licensee');
  if (!roles.length) fail(403, isAuthor ? 'Someone other than the author has to review this mailing.' : 'Only reviewers and marketing managers can approve mailings.');
  const before = await approvalsSinceSubmit(db, String(r.id), Number(r.content_rev));
  if (before.some(a => a.actor_id === me.id)) fail(409, 'You’ve already approved this version.');
  const all = [...before.map(a => a.role), roles.join('+')].join('+').split('+');
  const done = all.includes('reviewer') && (!licensee || all.includes('licensee'));
  const [res] = await db.batch([
    db.prepare(`UPDATE mailings SET ${done ? "approval_status = 'Approved', approved_rev = content_rev," : ''} updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ? AND approval_status = 'In review'`).bind(nowIso(), r.id, v.rev),
    record(db, r, 'approved', me.id, roles.join('+'), v.comment),
  ]);
  assertUpdated(res, 'This mailing');
  await audit(c, roles.includes('licensee') ? 'Approved mailing (lawyer)' : 'Approved mailing', String(r.name));
  const waiting = done ? '' : !all.includes('reviewer') ? 'a reviewer' : 'a lawyer';
  return c.json({ ok: true, approved: done, waitingFor: waiting });
});

emailCampaigns.post('/mailings/:id/:action{request-changes|withdraw}', async c => {
  const action = c.req.param('action');
  const v = await body(c, z.object({ rev, comment: action === 'request-changes' ? z.string().trim().min(3, 'is required: say what needs to change').max(1000) : text(1000) }));
  const { m: r, brand } = await loadMailing(c, c.req.param('id'));
  if (r.status !== 'Draft') fail(409, 'Unschedule the mailing first.');
  const db = c.env.DB, me = c.get('member'), sRow = await loadSenderRow(db, brand.id);
  const isAuthor = me.id === r.created_by || me.id === r.edited_by;
  if (action === 'request-changes') {
    if (r.approval_status !== 'In review') fail(409, 'This mailing isn’t waiting for review.');
    if (!(!isAuthor && (await canReview(c, brand))) && !(needsLicensee(sRow, brand) && isLicensee(me, brand))) fail(403, 'Only reviewers can ask for changes.');
  } else {
    if (!['In review', 'Approved'].includes(String(r.approval_status))) fail(409, 'This mailing isn’t in review or approved.');
    if (!isAuthor && !(await canSend(c)) && !(await canReview(c, brand))) fail(403, 'Only the author, reviewers or managers can withdraw it.');
  }
  const [res] = await db.batch([
    db.prepare(`UPDATE mailings SET approval_status = ?, approved_rev = NULL, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ? AND status = 'Draft'`)
      .bind(action === 'request-changes' ? 'Changes requested' : 'Not submitted', nowIso(), r.id, v.rev),
    record(db, r, action === 'request-changes' ? 'changes_requested' : 'withdrawn', me.id, isAuthor ? 'author' : 'reviewer', v.comment),
  ]);
  assertUpdated(res, 'This mailing');
  await audit(c, action === 'request-changes' ? 'Asked for changes to mailing' : 'Withdrew mailing from review', String(r.name));
  return c.json({ ok: true });
});

/* ---------------- Sending ---------------- */
emailCampaigns.post('/mailings/:id/send', async c => {
  if (!(await canSend(c))) fail(403, 'Only administrators and marketing managers can send mailings.');
  const v = await body(c, z.object({ rev, scheduledAt: z.string().datetime({ offset: true }).optional() }));
  const { m: r, brand } = await loadMailing(c, c.req.param('id'));
  if (r.status !== 'Draft') fail(409, 'Only a draft can be sent.');
  const db = c.env.DB, sRow = await loadSenderRow(db, brand.id);
  const blocks = checkMailing(contentOf(r), sRow ? senderFromRow(sRow, brand) : null).filter(x => x.level === 'block');
  if (blocks.length) fail(400, blocks[0].text);
  const problem = mailingProblem(r, brand, sRow);
  if (problem) fail(400, problem);
  if (!providerReady(c.env)) fail(400, 'Email sending isn’t configured yet (see GO-LIVE.md, “Email sending”).');
  if (!r.breaker_override_at) { const br = await brandBreaker(db, brand.id); if (br.tripped) fail(409, breakerText(br)); }
  const s = await audienceSummary(db, { id: String(r.id), brand: brand.id, audience: String(r.audience) }, today(), new Date(), brand.frequencyDays);
  if (!s.eligible) fail(400, 'Nobody in this audience can be emailed right now.');
  const at = v.scheduledAt ? new Date(v.scheduledAt) : new Date();
  if (at.getTime() < Date.now() - 60_000) fail(400, 'Choose a time in the future.');
  const res = await db.prepare("UPDATE mailings SET status = 'Scheduled', scheduled_at = ?, sent_by = ?, pause_reason = '', updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ? AND status = 'Draft' AND approval_status = 'Approved' AND approved_rev = content_rev")
    .bind(at.toISOString(), c.get('member').id, nowIso(), r.id, v.rev).run();
  assertUpdated(res, 'This mailing');
  await audit(c, v.scheduledAt ? 'Scheduled mailing' : 'Started mailing', `${brand.id}: ${r.name} (${s.eligible} eligible, ${s.matched - s.eligible} blocked)`);
  return c.json({ ok: true, scheduledAt: at.toISOString(), eligible: s.eligible });
});

/** The Owner lets one mailing start although the brand's spam complaints are above the circuit-breaker level. */
emailCampaigns.post('/mailings/:id/breaker-override', async c => {
  if (!isOwner(c.get('member'))) fail(403, 'Only Jasmine can approve this.');
  const v = await body(c, z.object({ rev, reason: z.string().trim().min(5, 'Say why it is safe to send.').max(500) }));
  const { m: r, brand } = await loadMailing(c, c.req.param('id'));
  if (r.status !== 'Draft') fail(409, 'Only a draft can be approved to start.');
  const res = await c.env.DB.prepare('UPDATE mailings SET breaker_override_by = ?, breaker_override_at = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?')
    .bind(c.get('member').id, nowIso(), nowIso(), r.id, v.rev).run();
  assertUpdated(res, 'This mailing');
  await audit(c, 'Allowed mailing past complaint limit', `${brand.id}: ${r.name}. ${v.reason}`);
  return c.json({ ok: true });
});

emailCampaigns.post('/mailings/:id/:action{pause|resume|cancel}', async c => {
  if (!(await canSend(c))) fail(403, 'Only administrators and marketing managers can do this.');
  const v = await body(c, z.object({ rev }));
  const { m: r } = await loadMailing(c, c.req.param('id'));
  const action = c.req.param('action'), db = c.env.DB, t = nowIso();
  const allowed: Record<string, string[]> = { pause: ['Sending'], resume: ['Paused'], cancel: ['Scheduled', 'Sending', 'Paused'] };
  if (!allowed[action].includes(String(r.status))) fail(409, `A ${String(r.status).toLowerCase()} mailing can’t be ${action === 'pause' ? 'paused' : action === 'resume' ? 'resumed' : 'cancelled'}.`);
  // Cancelling before sending starts returns it to Draft (still approved); after it starts, the rest of the queue is dropped.
  const next = action === 'pause' ? 'Paused' : action === 'resume' ? 'Sending' : r.status === 'Scheduled' ? 'Draft' : 'Cancelled';
  const stmts = [db.prepare(`UPDATE mailings SET status = ?1, pause_reason = ?2, ${next === 'Draft' ? 'scheduled_at = NULL, sent_by = NULL,' : ''} ${next === 'Cancelled' ? 'finished_at = ?6,' : ''} updated_at = ?6, rev = rev + 1 WHERE id = ?3 AND rev = ?4 AND status = ?5`)
    .bind(next, action === 'pause' ? `Paused by ${c.get('member').name}` : '', r.id, v.rev, r.status, t)];
  if (next === 'Cancelled') stmts.push(db.prepare("UPDATE mailing_recipients SET status = 'Skipped', skip_reason = 'Mailing cancelled', error = 'Mailing cancelled' WHERE mailing_id = ?1 AND status = 'Queued' AND (SELECT status FROM mailings WHERE id = ?1) = 'Cancelled'").bind(r.id));
  const [res] = await db.batch(stmts);
  assertUpdated(res, 'This mailing');
  await audit(c, { pause: 'Paused mailing', resume: 'Resumed mailing', cancel: 'Cancelled mailing' }[action] ?? action, String(r.name));
  return c.json({ ok: true, status: next });
});

/* ---------------- Report ---------------- */
emailCampaigns.get('/mailings/:id/report', async c => {
  const { m: r } = await loadMailing(c, c.req.param('id'));
  const db = c.env.DB;
  const [statuses, reasons, events, links, domains] = await db.batch<Record<string, unknown>>([
    db.prepare('SELECT status, COUNT(*) AS n FROM mailing_recipients WHERE mailing_id = ? GROUP BY status').bind(r.id),
    db.prepare("SELECT skip_reason AS reason, COUNT(*) AS n FROM mailing_recipients WHERE mailing_id = ? AND status = 'Skipped' GROUP BY skip_reason ORDER BY n DESC").bind(r.id),
    db.prepare('SELECT type, subtype, COUNT(*) AS n FROM email_events WHERE mailing_id = ? GROUP BY type, subtype ORDER BY n DESC').bind(r.id),
    db.prepare("SELECT url, COUNT(*) AS clicks, COUNT(DISTINCT subscriber_id) AS people FROM email_events WHERE mailing_id = ? AND type = 'click' AND url <> '' GROUP BY url ORDER BY clicks DESC LIMIT 20").bind(r.id),
    db.prepare(`SELECT lower(substr(email, instr(email, '@') + 1)) AS domain, COUNT(*) AS sent, SUM(delivered_at IS NOT NULL) AS delivered, SUM(bounced) AS bounced, SUM(first_click_at IS NOT NULL) AS clicked
      FROM mailing_recipients WHERE mailing_id = ? AND status = 'Sent' GROUP BY domain ORDER BY sent DESC LIMIT 10`).bind(r.id),
  ]);
  const skipped = (reason: string) => db.prepare("SELECT email FROM mailing_recipients WHERE mailing_id = ? AND status = 'Skipped' AND skip_reason = ? ORDER BY email LIMIT 20").bind(r.id, reason).all<{ email: string }>();
  return c.json({
    counts: Object.fromEntries(statuses.results.map(x => [String(x.status), Number(x.n)])),
    totals: { sent: Number(r.sent_count), delivered: Number(r.delivered_count), clicked: Number(r.click_count), opened: Number(r.open_count), bounced: Number(r.bounce_count), complaints: Number(r.complaint_count), unsubscribed: Number(r.unsubscribe_count) },
    skipped: await Promise.all(reasons.results.map(async x => ({ reason: String(x.reason || 'Skipped'), count: Number(x.n), sample: (await skipped(String(x.reason))).results.map(e => e.email) }))),
    events: rowsToApi(events.results), links: rowsToApi(links.results), domains: rowsToApi(domains.results),
  });
});

/** Development only: run the once-a-minute sender now. */
emailCampaigns.post('/run-queue', async c => {
  requireAdmin(c);
  if (c.env.ENVIRONMENT !== 'development') fail(404, 'Not found.');
  return c.json(await runScheduler(c.env));
});
