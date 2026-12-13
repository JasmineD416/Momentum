import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';
import { CURRENCIES } from '../../shared/constants';
import {
  APPROVAL_KINDS, CAMPAIGN_TYPES, DONE_DELIVERABLE_STAGES, MC_PRIORITIES, OPEN_TASK_STATES, PRODUCTION_STAGES, RECURRENCES, SENSITIVE_FLAGS, TASK_STATES,
} from '../../shared/mcc';
import { addDays } from '../../shared/time';
import type { AppEnv } from '../env';
import { audit, body, businessDate, fail, httpsUrl, newId, nowIso, optDate, rev, text, toApi } from '../util';
import { specialistProblems } from './mccspecial';
import { access, checkPerson, diff, histStmt, historyFor, marketingPeople, noSecrets, pathOf, seeBrand, type Access, type Row } from './mcc';

/**
 * Marketing Command Centre, Phase 2: the campaign lifecycle, tasks with dependencies, templates and recurrence, content briefs
 * with channel deliverables, versioned approvals, the calendar and My Work. Every rule is enforced here, not only in the screens.
 *
 * Approval authority: the executive (the Owner) approves campaigns, final content and compliance reviews. Managers approve only
 * what the executive has delegated in settings (none by default), and never sensitive or legal-jurisdiction work.
 */
export const mccOps = new Hono<AppEnv>();

type Stmt = ReturnType<D1Database['prepare']>;
export const isEditor = (a: Access) => a.role === 'Executive' || a.role === 'Manager';
export const inScope = (a: Access, brandIds: string[]) => isEditor(a) || (a.role === 'Contributor' && brandIds.some(id => a.scope.has(id)));
const today = () => businessDate();
export const json = <T>(s: unknown, d: T): T => { try { return s ? JSON.parse(String(s)) as T : d; } catch { return d; } };

/* ---------------- Settings ---------------- */

type Settings = { campaignLimitCents: number | null; routineContent: boolean };
export async function loadSettings(db: D1Database): Promise<Settings> {
  const { results } = await db.prepare('SELECT key, value FROM mc_settings').all<{ key: string; value: string }>();
  const v = Object.fromEntries(results.map(r => [r.key, json<unknown>(r.value, null)]));
  return { campaignLimitCents: typeof v.campaignLimitCents === 'number' ? v.campaignLimitCents : null, routineContent: v.routineContent === true };
}

mccOps.get('/settings', async c => {
  const a = await access(c);
  return c.json({ ...(await loadSettings(c.env.DB)), canEdit: a.role === 'Executive' });
});
mccOps.put('/settings', async c => {
  const a = await access(c);
  if (a.role !== 'Executive') fail(403, 'Only the marketing executive can delegate approvals.');
  const v = await body(c, z.object({ campaignLimitCents: z.number().int().min(0).nullable(), routineContent: z.boolean() }));
  const before = await loadSettings(c.env.DB), t = nowIso();
  const put = (k: string, val: unknown) => c.env.DB.prepare('INSERT INTO mc_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
    .bind(k, JSON.stringify(val), a.m.id, t);
  await c.env.DB.batch([put('campaignLimitCents', v.campaignLimitCents), put('routineContent', v.routineContent),
    histStmt(c, 'settings', 'approvals', 'Approval delegation changed', diff(before as unknown as Row, v as unknown as Row, ['campaignLimitCents', 'routineContent']))]);
  await audit(c, 'Changed marketing approval delegation', `campaigns up to ${v.campaignLimitCents ?? 'none'}; routine content ${v.routineContent ? 'on' : 'off'}`);
  return c.json({ ok: true });
});

/* ---------------- Notices ---------------- */

/** One notice per event and person (repeats are ignored); never to the person who did it. */
export function notice(c: Context<AppEnv>, memberId: unknown, kind: string, title: string, detail: string, link: string, dedupe: string): Stmt[] {
  if (!memberId || memberId === c.get('member').id) return [];
  return [c.env.DB.prepare('INSERT INTO mc_notices (id, member_id, kind, title, detail, link, dedupe, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (member_id, dedupe) DO NOTHING')
    .bind(newId(), memberId, kind, title.slice(0, 200), detail.slice(0, 300), link, dedupe, nowIso())];
}
/** The executive, plus managers when they may decide this kind of approval. */
async function approvers(c: Context<AppEnv>, managersToo: boolean) {
  const people = await marketingPeople(c);
  const { results: roles } = await c.env.DB.prepare('SELECT member_id, role FROM mc_roles').all<{ member_id: string; role: string }>();
  const role = new Map(roles.map(r => [r.member_id, r.role]));
  return people.filter(p => p.role === 'Owner' || (managersToo && (role.get(String(p.id)) ?? (p.role === 'Administrator' ? 'Manager' : '')) === 'Manager')).map(p => String(p.id));
}

/* ---------------- Legal and brand gates ---------------- */

/** Legal marketing only in approved jurisdictions, and only for the practice areas authorized there. */
export function legalProblems(a: Access, brandIds: string[], practiceArea: string) {
  const out: string[] = [];
  for (const id of brandIds) for (let b = a.byId.get(id); b; b = b.parent_id ? a.byId.get(b.parent_id) : undefined) {
    if (b.category !== 'Jurisdiction') continue;
    const areas = json<string[]>(b.practice_areas, []), where = pathOf(a, b.id);
    if (b.status !== 'Active') out.push(`${where} isn’t approved for marketing yet (${b.status.toLowerCase()}).`);
    else if (!practiceArea) out.push(`Choose the practice area: marketing in ${where} is limited to ${areas.join(', ') || 'nothing yet'}.`);
    else if (!areas.includes(practiceArea)) out.push(`${practiceArea} isn’t authorized for marketing in ${where}${areas.length ? ` (only ${areas.join(', ')})` : ''}.`);
  }
  return [...new Set(out)];
}
export const touchesJurisdiction = (a: Access, brandIds: string[]) =>
  brandIds.some(id => { for (let b = a.byId.get(id); b; b = b.parent_id ? a.byId.get(b.parent_id) : undefined) if (b.category === 'Jurisdiction') return true; return false; });
const brandLive = (a: Access, id: string) => { for (let b = a.byId.get(id); b; b = b.parent_id ? a.byId.get(b.parent_id) : undefined) if (b.status === 'Archived' || b.status === 'Paused') return false; return true; };

/* ---------------- Campaigns ---------------- */

export type Campaign = Row & { id: string; stage: string; owner_id: string; budget_cents: number; currency: string; practice_area: string; brandIds: string[]; primaryId: string | null; rev: number };

export async function loadCampaigns(c: Context<AppEnv>, a: Access, where = '', args: unknown[] = []): Promise<Campaign[]> {
  const db = c.env.DB;
  const { results } = await db.prepare(`SELECT ca.*, o.name AS owner_name, s.name AS supervisor_name, ap.name AS approved_by_name FROM campaigns ca
    LEFT JOIN members o ON o.id = ca.owner_id LEFT JOIN members s ON s.id = ca.supervisor_id LEFT JOIN members ap ON ap.id = ca.approved_by ${where}
    ORDER BY ca.stage IN ('Completed', 'Cancelled', 'Archived'), ca.start_date DESC, ca.name COLLATE NOCASE LIMIT 2000`).bind(...args).all<Row>();
  const { results: links } = await db.prepare('SELECT * FROM mc_campaign_brands').all<Row>();
  return results.flatMap(r => {
    const mine = links.filter(l => l.campaign_id === r.id);
    const all = mine.map(l => String(l.brand_id));
    if (all.length && !all.some(id => a.visible(id))) return [];
    return [{ ...r, brandIds: all.filter(id => a.visible(id)), primaryId: String(mine.find(l => l.is_primary)?.brand_id ?? all[0] ?? '') || null, allocations: mine } as unknown as Campaign];
  });
}
export async function seeCampaign(c: Context<AppEnv>, a: Access, id: string) {
  const [ca] = await loadCampaigns(c, a, 'WHERE ca.id = ?', [id]);
  if (!ca) fail(404, 'Campaign not found.');
  return ca!;
}
export const canEditCampaign = (a: Access, ca: Campaign) => isEditor(a) || ca.owner_id === a.m.id || (a.role === 'Contributor' && inScope(a, ca.brandIds));

export async function taskProgress(db: D1Database, field: 'campaign_id' | 'deliverable_id', ids: string[]) {
  const out = new Map<string, { done: number; total: number; open: number; overdue: number }>();
  if (!ids.length) return out;
  const { results } = await db.prepare(`SELECT ${field} AS pid, SUM(required = 1 AND state <> 'Cancelled') AS total, SUM(required = 1 AND state = 'Done') AS done,
      SUM(state NOT IN ('Done', 'Cancelled')) AS open, SUM(state NOT IN ('Done', 'Cancelled') AND due_date <> '' AND due_date < ?) AS overdue
    FROM mc_tasks WHERE ${field} IN (${ids.map(() => '?').join(',')}) GROUP BY ${field}`).bind(today(), ...ids).all<Row>();
  for (const r of results) out.set(String(r.pid), { done: Number(r.done ?? 0), total: Number(r.total ?? 0), open: Number(r.open ?? 0), overdue: Number(r.overdue ?? 0) });
  return out;
}

const campaignOut = (a: Access, ca: Campaign, extra: Row = {}) => ({
  ...toApi<Row>(ca), sensitive: json<string[]>(ca.sensitive, []), allocations: undefined,
  brands: ((ca.allocations as Row[]) ?? []).filter(l => a.visible(String(l.brand_id))).map(l => ({ id: l.brand_id, path: pathOf(a, String(l.brand_id)), isPrimary: !!l.is_primary, allocationPct: l.allocation_pct })),
  ...extra,
});

mccOps.get('/campaigns', async c => {
  const a = await access(c);
  const list = await loadCampaigns(c, a);
  const prog = await taskProgress(c.env.DB, 'campaign_id', list.map(x => x.id));
  const { results: pend } = await c.env.DB.prepare("SELECT target_id, COUNT(*) AS n FROM mc_approvals WHERE target_type = 'campaign' AND decision = 'Pending' GROUP BY target_id").all<Row>();
  const { results: dl } = await c.env.DB.prepare(`SELECT co.campaign_id, COUNT(*) AS n, SUM(d.stage IN ('Published – verified', 'Performance reviewed')) AS done FROM mc_deliverables d
    JOIN mc_content co ON co.id = d.content_id WHERE co.campaign_id IS NOT NULL AND d.stage <> 'Cancelled' GROUP BY co.campaign_id`).all<Row>();
  return c.json({
    campaigns: list.map(ca => campaignOut(a, ca, {
      progress: prog.get(ca.id) ?? { done: 0, total: 0, open: 0, overdue: 0 },
      pendingApproval: Number(pend.find(p => p.target_id === ca.id)?.n ?? 0) > 0,
      deliverables: { total: Number(dl.find(d => d.campaign_id === ca.id)?.n ?? 0), done: Number(dl.find(d => d.campaign_id === ca.id)?.done ?? 0) },
    })),
  });
});

const utmPart = z.string().trim().max(120).regex(/^[^&#?=]*$/, 'can’t contain & # ? or =').default('');
const campaignIn = z.object({
  name: z.string().trim().min(1, 'is required').max(200),
  brandIds: z.array(z.string()).min(1, 'Choose at least one brand.').max(20),
  primaryBrandId: z.string().nullable().default(null),
  allocations: z.record(z.string(), z.number().min(0).max(100)).default({}),
  ownerId: z.string().min(1, 'is required'), supervisorId: z.string().nullable().default(null),
  campaignType: z.union([z.enum(CAMPAIGN_TYPES), z.literal('')]).default(''),
  objective: text(2000), audience: text(500), market: text(200), practiceArea: text(100),
  priority: z.enum(MC_PRIORITIES).default('Normal'), startDate: optDate, endDate: optDate,
  currency: z.enum(CURRENCIES).default('CAD'), budgetCents: z.number().int().min(0).default(0),
  metric: text(300), baseline: text(200), target: text(200), expectedDeliverables: text(2000),
  sensitive: z.array(z.enum(SENSITIVE_FLAGS)).default([]),
  landingUrl: httpsUrl, utmSource: utmPart, utmMedium: utmPart, utmCampaign: utmPart, utmContent: utmPart, utmTerm: utmPart, notes: text(4000),
});
type CampaignIn = z.infer<typeof campaignIn>;

async function checkCampaignIn(c: Context<AppEnv>, a: Access, v: CampaignIn) {
  for (const id of v.brandIds) seeBrand(a, id);
  if (v.primaryBrandId && !v.brandIds.includes(v.primaryBrandId)) fail(400, 'The primary brand must be one of the campaign’s brands.');
  await checkPerson(c, v.ownerId, 'owner'); await checkPerson(c, v.supervisorId, 'supervisor');
  if (v.startDate && v.endDate && v.endDate < v.startDate) fail(400, 'The end date can’t be before the start date.');
  const alloc = Object.entries(v.allocations).filter(([id]) => v.brandIds.includes(id));
  if (alloc.length) {
    if (alloc.length !== v.brandIds.length) fail(400, 'Give a cost share for every brand, or none.');
    const sum = alloc.reduce((n, [, p]) => n + p, 0);
    if (Math.abs(sum - 100) > 0.01) fail(400, `Cost shares must add up to 100% (they add up to ${Math.round(sum * 100) / 100}%).`);
  }
  noSecrets([v.objective, v.notes, v.expectedDeliverables]);
  // An Ontario personal injury campaign can't be pointed at Alberta, even as a draft.
  const wrongArea = legalProblems(a, v.brandIds, v.practiceArea).filter(p => p.includes('isn’t authorized'));
  if (wrongArea.length) fail(400, wrongArea.join(' '));
}
/** The older brand name kept on the campaign row, for pages that predate the Command Centre. */
const legacyName = (a: Access, brandId: string) => { let b = a.byId.get(brandId)!; while (b.parent_id && a.byId.get(b.parent_id)) b = a.byId.get(b.parent_id)!; return b.legacy_brand || b.name; };
function brandLinkStmts(c: Context<AppEnv>, id: string, v: CampaignIn) {
  const primary = v.primaryBrandId ?? v.brandIds[0];
  return [c.env.DB.prepare('DELETE FROM mc_campaign_brands WHERE campaign_id = ?').bind(id),
    ...[...new Set(v.brandIds)].map(b => c.env.DB.prepare('INSERT INTO mc_campaign_brands (campaign_id, brand_id, is_primary, allocation_pct) VALUES (?, ?, ?, ?)')
      .bind(id, b, b === primary ? 1 : 0, v.allocations[b] ?? null))];
}
const CAMPAIGN_FIELDS: [keyof CampaignIn, string][] = [['name', 'name'], ['ownerId', 'owner_id'], ['supervisorId', 'supervisor_id'], ['campaignType', 'campaign_type'], ['objective', 'objective'],
  ['audience', 'audience'], ['market', 'market'], ['practiceArea', 'practice_area'], ['priority', 'priority'], ['startDate', 'start_date'], ['endDate', 'end_date'], ['currency', 'currency'],
  ['budgetCents', 'budget_cents'], ['metric', 'metric'], ['baseline', 'baseline'], ['target', 'target'], ['expectedDeliverables', 'expected_deliverables'], ['landingUrl', 'landing_url'], ['utmSource', 'utm_source'], ['utmMedium', 'utm_medium'], ['utmCampaign', 'utm_campaign'], ['utmContent', 'utm_content'], ['utmTerm', 'utm_term'], ['notes', 'notes']];

mccOps.post('/campaigns', async c => {
  const a = await access(c);
  const v = await body(c, campaignIn);
  if (!inScope(a, v.brandIds)) fail(403, 'You can add campaigns only for the brands you are assigned to.');
  await checkCampaignIn(c, a, v);
  const id = newId(), t = nowIso(), primary = v.primaryBrandId ?? v.brandIds[0];
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO campaigns (id, brand, status, stage, sensitive, ${CAMPAIGN_FIELDS.map(([, col]) => col).join(', ')}, created_by, created_at, updated_by, updated_at)
      VALUES (?, ?, 'Planned', 'Draft', ?, ${CAMPAIGN_FIELDS.map(() => '?').join(', ')}, ?, ?, ?, ?)`)
      .bind(id, legacyName(a, primary), JSON.stringify(v.sensitive), ...CAMPAIGN_FIELDS.map(([k]) => v[k] as unknown), a.m.id, t, a.m.id, t),
    ...brandLinkStmts(c, id, v),
    histStmt(c, 'campaign', id, 'Created as a draft'),
    ...notice(c, v.ownerId, 'Campaign assigned to you', v.name, 'You own this campaign.', `campaign/${id}`, `campaign-owner:${id}:${v.ownerId}`),
  ]);
  await audit(c, 'Created campaign', v.name, v.brandIds.some(b => a.isRestricted(b)) ? 'properties' : 'general');
  return c.json({ id }, 201);
});

mccOps.get('/campaigns/:id', async c => {
  const a = await access(c);
  const ca = await seeCampaign(c, a, c.req.param('id'));
  const db = c.env.DB;
  const tasks = await loadTasks(c, a, 'WHERE t.campaign_id = ?', [ca.id]);
  const { results: content } = await db.prepare('SELECT id, title, brand_id, status, proposed_date FROM mc_content WHERE campaign_id = ? ORDER BY proposed_date, created_at').bind(ca.id).all<Row>();
  const { results: dels } = await db.prepare(`SELECT d.id, d.content_id, d.stage, d.required, d.scheduled_at, d.due_date, ch.platform, ch.account_name, ch.handle FROM mc_deliverables d
    JOIN mc_channels ch ON ch.id = d.channel_id JOIN mc_content co ON co.id = d.content_id WHERE co.campaign_id = ?`).bind(ca.id).all<Row>();
  const { results: approvals } = await db.prepare(`SELECT ap.*, r.name AS reviewer_name, q.name AS requested_by_name, dcd.name AS decided_by_name FROM mc_approvals ap
    LEFT JOIN members r ON r.id = ap.reviewer_id LEFT JOIN members q ON q.id = ap.requested_by LEFT JOIN members dcd ON dcd.id = ap.decided_by
    WHERE ap.target_type = 'campaign' AND ap.target_id = ? ORDER BY ap.requested_at DESC`).bind(ca.id).all<Row>();
  const s = await loadSettings(db);
  const pending = approvals.find(p => p.decision === 'Pending');
  return c.json({
    campaign: campaignOut(a, ca, { progress: (await taskProgress(db, 'campaign_id', [ca.id])).get(ca.id) ?? { done: 0, total: 0, open: 0, overdue: 0 } }),
    tasks,
    content: content.filter(x => a.visible(String(x.brand_id))).map(x => ({ ...toApi<Row>(x), brandPath: pathOf(a, String(x.brand_id)), deliverables: dels.filter(d => d.content_id === x.id).map(d => toApi(d)) })),
    approvals: approvals.map(p => toApi(p)),
    legal: legalProblems(a, ca.brandIds, ca.practice_area),
    history: await historyFor(c, 'campaign', ca.id),
    can: {
      edit: canEditCampaign(a, ca), manage: isEditor(a), executive: a.role === 'Executive',
      decide: !!pending && canDecide(a, pending, { budgetCents: ca.budget_cents, sensitive: json(ca.sensitive, []), jurisdiction: touchesJurisdiction(a, ca.brandIds), brandIds: ca.brandIds }, s),
    },
  });
});

mccOps.put('/campaigns/:id', async c => {
  const a = await access(c);
  const ca = await seeCampaign(c, a, c.req.param('id'));
  if (!canEditCampaign(a, ca)) fail(403, 'You can edit only your own campaigns or those for your brands.');
  const v = await body(c, campaignIn.extend({ rev }));
  if (ca.rev !== v.rev) fail(409, 'This campaign was changed by someone else since you opened it. Refresh and try again.');
  if (['Completed', 'Cancelled', 'Archived'].includes(ca.stage)) fail(409, `This campaign is ${ca.stage.toLowerCase()}. Reopen it first.`);
  await checkCampaignIn(c, a, v);
  // After approval, the budget and brands were what the executive agreed to.
  const approved = ['Approved', 'In progress', 'Blocked'].includes(ca.stage);
  if (approved && a.role !== 'Executive') {
    if (v.budgetCents > Number(ca.budget_cents) || v.currency !== ca.currency) fail(403, 'A higher budget needs the executive’s approval. Ask Jasmine to change it.');
    if (v.brandIds.some(b => !ca.brandIds.includes(b))) fail(403, 'Adding a brand to an approved campaign needs the executive’s approval.');
    if (v.practiceArea !== ca.practice_area) fail(403, 'Changing the practice area of an approved campaign needs the executive’s approval.');
  }
  const after: Row = Object.fromEntries(CAMPAIGN_FIELDS.map(([k, col]) => [col, v[k] as unknown]));
  const changes = diff(ca, after, CAMPAIGN_FIELDS.map(([, col]) => col));
  if (JSON.stringify(json(ca.sensitive, [])) !== JSON.stringify(v.sensitive)) changes.sensitive = [ca.sensitive, JSON.stringify(v.sensitive)];
  const brandsBefore = [...ca.brandIds].sort().join(','), brandsAfter = [...v.brandIds].sort().join(',');
  if (brandsBefore !== brandsAfter) changes.brands = [ca.brandIds.map(b => pathOf(a, b)).join('; '), v.brandIds.map(b => pathOf(a, b)).join('; ')];
  const primary = v.primaryBrandId ?? v.brandIds[0];
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE campaigns SET ${CAMPAIGN_FIELDS.map(([, col]) => `${col} = ?`).join(', ')}, brand = ?, sensitive = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
      .bind(...CAMPAIGN_FIELDS.map(([k]) => v[k] as unknown), legacyName(a, primary), JSON.stringify(v.sensitive), a.m.id, nowIso(), ca.id, v.rev),
    ...brandLinkStmts(c, ca.id, v),
    ...(Object.keys(changes).length ? [histStmt(c, 'campaign', ca.id, 'Edited', changes)] : []),
    ...(v.ownerId !== ca.owner_id ? [
      ...notice(c, v.ownerId, 'Campaign assigned to you', v.name, 'You now own this campaign.', `campaign/${ca.id}`, `campaign-owner:${ca.id}:${v.ownerId}`),
      ...notice(c, ca.owner_id, 'Campaign reassigned', v.name, 'This campaign now has a different owner.', `campaign/${ca.id}`, `campaign-reassigned:${ca.id}:${v.ownerId}`),
    ] : []),
  ]);
  await audit(c, 'Edited campaign', v.name);
  return c.json({ ok: true, rev: v.rev + 1 });
});

/** Everything a proposal must say before it goes for approval. */
function proposalGaps(ca: Campaign) {
  const need: [string, unknown][] = [['objective', ca.objective], ['audience', ca.audience], ['market', ca.market], ['campaign type', ca.campaign_type], ['start date', ca.start_date],
    ['end date', ca.end_date], ['target metric', ca.metric], ['baseline', ca.baseline], ['target', ca.target], ['expected deliverables', ca.expected_deliverables]];
  const missing = need.filter(([, val]) => !String(val ?? '').trim()).map(([k]) => k);
  if (!ca.brandIds.length) missing.unshift('brand');
  return missing;
}

const stageIn = z.object({
  to: z.enum(['Draft', 'Proposed', 'In progress', 'Blocked', 'Completed', 'Cancelled', 'Archived']),
  reason: text(1000), actualResults: text(4000), lessons: text(4000), followUp: text(2000), exception: text(1000),
});

mccOps.post('/campaigns/:id/stage', async c => {
  const a = await access(c);
  const ca = await seeCampaign(c, a, c.req.param('id'));
  const v = await body(c, stageIn);
  const db = c.env.DB, t = nowIso(), from = ca.stage, name = String(ca.name);
  const stmts: Stmt[] = [];
  const set = (extra = '', ...args: unknown[]) => stmts.push(db.prepare(`UPDATE campaigns SET stage = ?${extra}, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`).bind(v.to, ...args, a.m.id, t, ca.id, ca.rev));
  const owner = canEditCampaign(a, ca);
  let action = `${from} → ${v.to}`;
  if (v.to === 'Proposed') {
    if (from !== 'Draft') fail(409, 'Only a draft can be proposed.');
    if (!owner) fail(403, 'Only the campaign owner or a manager can propose it.');
    const gaps = proposalGaps(ca);
    if (gaps.length) fail(400, `Before proposing, add: ${gaps.join(', ')}.`);
    const legal = legalProblems(a, ca.brandIds, ca.practice_area);
    if (legal.length) fail(400, legal.join(' '));
    set();
    const apId = newId(), s = await loadSettings(db);
    const managersMay = s.campaignLimitCents !== null && ca.budget_cents <= s.campaignLimitCents && !json<string[]>(ca.sensitive, []).length && !touchesJurisdiction(a, ca.brandIds);
    stmts.push(db.prepare(`INSERT INTO mc_approvals (id, target_type, target_id, kind, requested_by, requested_at, note) VALUES (?, 'campaign', ?, 'Campaign approval', ?, ?, ?)`).bind(apId, ca.id, a.m.id, t, v.reason));
    for (const p of await approvers(c, managersMay)) stmts.push(...notice(c, p, 'Campaign to approve', name, `Proposed by ${a.m.name}`, `approvals`, `approval:${apId}`));
    action = 'Proposed for approval';
  } else if (v.to === 'Draft') {
    if (from !== 'Proposed') fail(409, 'Only a proposed campaign can be withdrawn to draft.');
    if (!owner) fail(403, 'Only the campaign owner or a manager can withdraw it.');
    set();
    stmts.push(db.prepare("UPDATE mc_approvals SET decision = 'Withdrawn', decided_by = ?, decided_at = ? WHERE target_type = 'campaign' AND target_id = ? AND decision = 'Pending'").bind(a.m.id, t, ca.id));
    action = 'Withdrawn to draft';
  } else if (v.to === 'In progress') {
    if (from === 'Approved' || from === 'Blocked') {
      if (!owner) fail(403, 'Only the campaign owner or a manager can start it.');
      const legal = legalProblems(a, ca.brandIds, ca.practice_area);
      if (legal.length) fail(400, legal.join(' '));
      set(", blocked_reason = ''");
      action = from === 'Blocked' ? 'Unblocked' : 'Started';
    } else if (from === 'Completed' || from === 'Cancelled') {
      if (!isEditor(a)) fail(403, 'Only a manager or the executive can reopen a campaign.');
      if (!v.reason) fail(400, 'Give the reason for reopening.');
      if (from === 'Cancelled' && !ca.approved_at) fail(409, 'This campaign was never approved. Copy it into a new draft instead.');
      set(", closed_at = NULL, closed_by = NULL, cancel_reason = ''");
      action = `Reopened: ${v.reason}`;
    } else fail(409, `A ${from.toLowerCase()} campaign can’t be put in progress.`);
  } else if (v.to === 'Blocked') {
    if (from !== 'In progress') fail(409, 'Only a campaign in progress can be blocked.');
    if (!owner) fail(403, 'Only the campaign owner or a manager can mark it blocked.');
    if (!v.reason) fail(400, 'Say what is blocking it.');
    set(', blocked_reason = ?', v.reason);
    action = `Blocked: ${v.reason}`;
  } else if (v.to === 'Cancelled') {
    if (['Completed', 'Cancelled', 'Archived'].includes(from)) fail(409, `This campaign is already ${from.toLowerCase()}.`);
    if (!isEditor(a) && !(owner && ['Draft', 'Proposed'].includes(from))) fail(403, 'Only a manager or the executive can cancel an approved campaign.');
    if (!v.reason) fail(400, 'Give the reason for cancelling.');
    set(', cancel_reason = ?, closed_at = ?, closed_by = ?', v.reason, t, a.m.id);
    // Open work is cancelled with the same reason; history keeps what was done.
    stmts.push(db.prepare(`UPDATE mc_tasks SET state = 'Cancelled', cancel_reason = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE campaign_id = ? AND state NOT IN ('Done', 'Cancelled')`)
      .bind(`Campaign cancelled: ${v.reason}`, a.m.id, t, ca.id));
    stmts.push(db.prepare("UPDATE mc_approvals SET decision = 'Withdrawn', decided_by = ?, decided_at = ? WHERE target_type = 'campaign' AND target_id = ? AND decision = 'Pending'").bind(a.m.id, t, ca.id));
    action = `Cancelled: ${v.reason}`;
  } else if (v.to === 'Completed') {
    if (from !== 'In progress') fail(409, 'Only a campaign in progress can be closed.');
    if (!isEditor(a)) fail(403, 'A manager or the executive closes campaigns.');
    if (!v.actualResults) fail(400, 'Record the actual results against the target before closing.');
    const { results: openTasks } = await db.prepare("SELECT title FROM mc_tasks WHERE campaign_id = ? AND required = 1 AND state NOT IN ('Done', 'Cancelled')").bind(ca.id).all<Row>();
    const { results: openDel } = await db.prepare(`SELECT ch.platform, co.title FROM mc_deliverables d JOIN mc_content co ON co.id = d.content_id JOIN mc_channels ch ON ch.id = d.channel_id
      WHERE co.campaign_id = ? AND d.required = 1 AND d.stage NOT IN (${DONE_DELIVERABLE_STAGES.map(() => '?').join(', ')})`).bind(ca.id, ...DONE_DELIVERABLE_STAGES).all<Row>();
    const open = [...openTasks.map(r => `task “${r.title}”`), ...openDel.map(r => `${r.platform} deliverable for “${r.title}”`)];
    if (open.length && !v.exception) fail(409, `Still open: ${open.slice(0, 8).join('; ')}${open.length > 8 ? ` and ${open.length - 8} more` : ''}. Finish, cancel with a reason, or (executive only) record an exception.`);
    if (open.length && a.role !== 'Executive') fail(403, 'Only the executive can close a campaign with work still open.');
    set(', actual_results = ?, lessons = ?, follow_up = ?, close_exception = ?, closed_at = ?, closed_by = ?', v.actualResults, v.lessons, v.followUp, open.length ? v.exception : '', t, a.m.id);
    action = open.length ? `Closed with an exception: ${v.exception}` : 'Closed';
  } else if (v.to === 'Archived') {
    if (!['Completed', 'Cancelled'].includes(from)) fail(409, 'Close or cancel the campaign before archiving it.');
    if (!isEditor(a)) fail(403, 'Only a manager or the executive can archive campaigns.');
    set();
  }
  stmts.push(histStmt(c, 'campaign', ca.id, action, { stage: [from, v.to] }));
  if (ca.owner_id !== a.m.id && ['Blocked', 'Cancelled', 'Completed'].includes(v.to)) stmts.push(...notice(c, ca.owner_id, `Campaign ${v.to.toLowerCase()}`, name, v.reason || action, `campaign/${ca.id}`, `campaign-stage:${ca.id}:${t}`));
  const res = await db.batch(stmts);
  if (!res[0].meta.changes) fail(409, 'This campaign was changed by someone else since you opened it. Refresh and try again.');
  await audit(c, `Campaign ${action}`.slice(0, 120), name);
  return c.json({ ok: true });
});

/** Make the template's tasks for an approved campaign: owners, due dates from the start date, and dependencies. */
mccOps.post('/campaigns/:id/generate', async c => {
  const a = await access(c);
  const ca = await seeCampaign(c, a, c.req.param('id'));
  if (!canEditCampaign(a, ca)) fail(403, 'Only the campaign owner or a manager can add template tasks.');
  if (!['Approved', 'In progress', 'Blocked'].includes(ca.stage)) fail(409, 'Template tasks are made once the campaign is approved.');
  const v = await body(c, z.object({ templateId: z.string() }));
  const tpl = await c.env.DB.prepare('SELECT * FROM mc_templates WHERE id = ? AND active = 1').bind(v.templateId).first<Row>();
  if (!tpl) fail(404, 'Template not found.');
  if (await c.env.DB.prepare('SELECT 1 FROM mc_tasks WHERE campaign_id = ? AND template_key LIKE ?').bind(ca.id, `${tpl!.id}:%`).first()) fail(409, 'This template’s tasks were already added to the campaign.');
  const items = json<TemplateItem[]>(tpl!.items, []);
  const base = String(ca.start_date || today()), t = nowIso(), db = c.env.DB;
  const ids = new Map(items.map(i => [i.key, newId()]));
  const stmts: Stmt[] = [];
  for (const i of items) {
    const deps = (i.dependsOn ?? []).filter(k => ids.has(k));
    stmts.push(db.prepare(`INSERT INTO mc_tasks (id, title, campaign_id, brand_id, assignee_id, priority, due_date, effort_hours, state, required, criteria, template_key, created_by, created_at, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(ids.get(i.key), i.title, ca.id, ca.primaryId, ca.owner_id, ca.priority ?? 'Normal', addDays(base, Number(i.offsetDays) || 0),
      i.effortHours ?? null, deps.length ? 'Backlog' : 'Ready', i.required === false ? 0 : 1, i.criteria ?? '', `${tpl!.id}:${i.key}`, a.m.id, t, a.m.id, t));
    for (const d of deps) stmts.push(db.prepare('INSERT INTO mc_task_deps (task_id, depends_on_id) VALUES (?, ?)').bind(ids.get(i.key), ids.get(d)));
  }
  stmts.push(histStmt(c, 'campaign', ca.id, `Added ${items.length} tasks from the “${tpl!.name}” template`));
  stmts.push(...notice(c, ca.owner_id, 'Tasks assigned to you', String(ca.name), `${items.length} tasks from the ${tpl!.name} template`, `campaign/${ca.id}`, `generate:${ca.id}:${tpl!.id}`));
  await db.batch(stmts);
  return c.json({ created: items.length });
});

/* ---------------- Templates ---------------- */

type TemplateItem = { key: string; title: string; offsetDays: number; effortHours?: number | null; required?: boolean; dependsOn?: string[]; criteria?: string };
const templateIn = z.object({
  name: z.string().trim().min(1).max(120), description: text(1000), active: z.boolean().default(true),
  items: z.array(z.object({
    key: z.string().trim().min(1).max(40).regex(/^[\w-]+$/, 'keys use letters, numbers, - and _'), title: z.string().trim().min(1).max(200),
    offsetDays: z.number().int().min(-365).max(730), effortHours: z.number().min(0).max(1000).nullable().default(null), required: z.boolean().default(true),
    dependsOn: z.array(z.string()).default([]), criteria: text(500),
  })).min(1, 'A template needs at least one task.').max(60),
});
function checkTemplate(items: z.infer<typeof templateIn>['items']) {
  const keys = new Set<string>();
  for (const i of items) { if (keys.has(i.key)) fail(400, `Two tasks use the key “${i.key}”.`); keys.add(i.key); }
  for (const i of items) for (const d of i.dependsOn) if (!keys.has(d)) fail(400, `“${i.title}” depends on “${d}”, which isn’t in the template.`);
  // No loops: walk each task's dependencies.
  const deps = new Map(items.map(i => [i.key, i.dependsOn]));
  const seen = new Set<string>(), stack = new Set<string>();
  const visit = (k: string) => { if (stack.has(k)) fail(400, 'The template’s dependencies go round in a circle.'); if (seen.has(k)) return; stack.add(k); for (const d of deps.get(k) ?? []) visit(d); stack.delete(k); seen.add(k); };
  for (const k of keys) visit(k);
}
mccOps.get('/templates', async c => {
  await access(c);
  const { results } = await c.env.DB.prepare('SELECT * FROM mc_templates ORDER BY active DESC, name').all<Row>();
  return c.json({ templates: results.map(r => ({ ...toApi<Row>(r), items: json(r.items, []), active: !!r.active })) });
});
mccOps.post('/templates', async c => {
  const a = await access(c);
  if (!isEditor(a)) fail(403, 'Only managers and the executive manage templates.');
  const v = await body(c, templateIn); checkTemplate(v.items);
  const id = newId(), t = nowIso();
  await c.env.DB.batch([c.env.DB.prepare('INSERT INTO mc_templates (id, name, kind, description, items, active, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, v.name, 'campaign', v.description, JSON.stringify(v.items), v.active ? 1 : 0, a.m.id, t, a.m.id, t), histStmt(c, 'template', id, 'Created')]);
  return c.json({ id }, 201);
});
mccOps.put('/templates/:id', async c => {
  const a = await access(c);
  if (!isEditor(a)) fail(403, 'Only managers and the executive manage templates.');
  const v = await body(c, templateIn.extend({ rev })); checkTemplate(v.items);
  const r = await c.env.DB.prepare('UPDATE mc_templates SET name = ?, description = ?, items = ?, active = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?')
    .bind(v.name, v.description, JSON.stringify(v.items), v.active ? 1 : 0, a.m.id, nowIso(), c.req.param('id'), v.rev).run();
  if (!r.meta.changes) fail(409, 'This template was changed by someone else since you opened it. Refresh and try again.');
  await histStmt(c, 'template', c.req.param('id'), 'Edited').run();
  return c.json({ ok: true });
});

/* ---------------- Tasks ---------------- */

export type TaskOut = Row & {
  id: string; title: string; state: string; rev: number; priority: string; dueDate: string; assigneeId: string | null; assigneeName: string | null; reviewerId: string | null;
  campaignId: string | null; campaignName: string | null; brandId: string | null; brandPath: string; effortHours: number | null; blockedReviewDate: string; blockedReason: string;
  updatedAt: string; createdAt: string; dependsOn: Row[]; waiting: boolean; overdue: boolean; canAct: boolean; required: boolean;
};
export async function loadTasks(c: Context<AppEnv>, a: Access, where = '', args: unknown[] = []) {
  const db = c.env.DB;
  const { results } = await db.prepare(`SELECT t.*, u.name AS assignee_name, r.name AS reviewer_name, bo.name AS blocker_owner_name, ca.name AS campaign_name, ca.stage AS campaign_stage
    FROM mc_tasks t LEFT JOIN members u ON u.id = t.assignee_id LEFT JOIN members r ON r.id = t.reviewer_id LEFT JOIN members bo ON bo.id = t.blocker_owner_id
    LEFT JOIN campaigns ca ON ca.id = t.campaign_id ${where} ORDER BY t.due_date = '', t.due_date, t.created_at LIMIT 3000`).bind(...args).all<Row>();
  if (!results.length) return [];
  const ids = results.map(r => String(r.id));
  const { results: deps } = await db.prepare(`SELECT d.task_id, d.depends_on_id, t.title, t.state FROM mc_task_deps d JOIN mc_tasks t ON t.id = d.depends_on_id
    WHERE d.task_id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all<Row>();
  const campIds = [...new Set(results.map(r => r.campaign_id).filter(Boolean).map(String))];
  const { results: links } = campIds.length ? await db.prepare(`SELECT campaign_id, brand_id FROM mc_campaign_brands WHERE campaign_id IN (${campIds.map(() => '?').join(',')})`).bind(...campIds).all<Row>() : { results: [] as Row[] };
  const d = today();
  return results.flatMap((t): TaskOut[] => {
    const cb = links.filter(l => l.campaign_id === t.campaign_id).map(l => String(l.brand_id));
    if (cb.length && !cb.some(id => a.visible(id))) return [];
    if (t.brand_id && !a.visible(String(t.brand_id))) return [];
    const mine = deps.filter(x => x.task_id === t.id);
    const brandIds = cb.length ? cb : t.brand_id ? [String(t.brand_id)] : [];
    return [{
      ...toApi<Row>(t), required: !!t.required, brandPath: t.brand_id ? pathOf(a, String(t.brand_id)) : '',
      dependsOn: mine.map(x => ({ id: x.depends_on_id, title: x.title, state: x.state })),
      waiting: mine.some(x => x.state !== 'Done' && x.state !== 'Cancelled'),
      overdue: !!t.due_date && String(t.due_date) < d && OPEN_TASK_STATES.includes(String(t.state)),
      canAct: isEditor(a) || t.assignee_id === a.m.id || t.reviewer_id === a.m.id || inScope(a, brandIds),
    } as unknown as TaskOut];
  });
}
async function seeTask(c: Context<AppEnv>, a: Access, id: string) {
  const [t] = await loadTasks(c, a, 'WHERE t.id = ?', [id]);
  if (!t) fail(404, 'Task not found.');
  return t!;
}

/** Refuse a dependency that would make a loop. */
async function checkDeps(db: D1Database, taskId: string | null, deps: string[]) {
  if (taskId && deps.includes(taskId)) fail(400, 'A task can’t depend on itself.');
  if (!deps.length) return;
  const found = await db.prepare(`SELECT COUNT(*) AS n FROM mc_tasks WHERE id IN (${deps.map(() => '?').join(',')})`).bind(...deps).first<{ n: number }>();
  if (Number(found?.n) !== new Set(deps).size) fail(400, 'Choose dependencies from existing tasks.');
  if (!taskId) return;
  const { results } = await db.prepare('SELECT task_id, depends_on_id FROM mc_task_deps').all<{ task_id: string; depends_on_id: string }>();
  const edges = new Map<string, string[]>();
  for (const e of results) if (e.task_id !== taskId) edges.set(e.task_id, [...(edges.get(e.task_id) ?? []), e.depends_on_id]);
  const seen = new Set<string>(), todo = [...deps];
  while (todo.length) { const x = todo.pop()!; if (x === taskId) fail(400, 'That dependency would make a loop: the other task already waits on this one.'); if (seen.has(x)) continue; seen.add(x); todo.push(...(edges.get(x) ?? [])); }
}

const taskIn = z.object({
  title: z.string().trim().min(1, 'is required').max(200),
  campaignId: z.string().nullable().default(null), deliverableId: z.string().nullable().default(null), brandId: z.string().nullable().default(null),
  assigneeId: z.string().nullable().default(null), reviewerId: z.string().nullable().default(null),
  priority: z.enum(MC_PRIORITIES).default('Normal'), dueDate: optDate, effortHours: z.number().min(0).max(1000).nullable().default(null),
  required: z.boolean().default(true), criteria: text(1000), dependsOn: z.array(z.string()).max(30).default([]),
  recurrence: z.enum(RECURRENCES).default(''), notes: text(2000),
});
type TaskIn = z.infer<typeof taskIn>;
async function checkTaskIn(c: Context<AppEnv>, a: Access, v: TaskIn, id: string | null) {
  let brandIds: string[] = [];
  if (v.campaignId) {
    const ca = await seeCampaign(c, a, v.campaignId);
    if (['Completed', 'Cancelled', 'Archived'].includes(ca.stage)) fail(409, `That campaign is ${ca.stage.toLowerCase()}.`);
    brandIds = ca.brandIds;
    if (!canEditCampaign(a, ca) && !inScope(a, brandIds)) fail(403, 'You can add tasks only to your campaigns or your brands.');
  } else if (v.brandId) { seeBrand(a, v.brandId); brandIds = [v.brandId]; }
  if (v.brandId) seeBrand(a, v.brandId);
  if (!v.campaignId && !isEditor(a) && !(brandIds.length && inScope(a, brandIds)) && v.assigneeId !== a.m.id) fail(403, 'You can add tasks for your brands, or for yourself.');
  if (v.deliverableId && !(await c.env.DB.prepare('SELECT 1 FROM mc_deliverables WHERE id = ?').bind(v.deliverableId).first())) fail(400, 'Choose an existing deliverable.');
  await checkPerson(c, v.assigneeId, 'assignee'); await checkPerson(c, v.reviewerId, 'reviewer');
  if (v.recurrence && !v.dueDate) fail(400, 'A recurring task needs a due date to repeat from.');
  noSecrets([v.title, v.criteria, v.notes]);
  await checkDeps(c.env.DB, id, v.dependsOn);
}

mccOps.get('/tasks', async c => {
  const a = await access(c);
  const where: string[] = [], args: unknown[] = [];
  const q = c.req.query();
  if (q.campaign) { where.push('t.campaign_id = ?'); args.push(q.campaign); }
  if (q.assignee) { where.push('t.assignee_id = ?'); args.push(q.assignee === 'me' ? a.m.id : q.assignee); }
  if (q.open === '1') where.push("t.state NOT IN ('Done', 'Cancelled')");
  return c.json({ tasks: await loadTasks(c, a, where.length ? `WHERE ${where.join(' AND ')}` : '', args) });
});

mccOps.post('/tasks', async c => {
  const a = await access(c);
  const v = await body(c, taskIn);
  await checkTaskIn(c, a, v, null);
  const db = c.env.DB, id = newId(), t = nowIso();
  let waiting = false;
  if (v.dependsOn.length) waiting = !!(await db.prepare(`SELECT 1 FROM mc_tasks WHERE id IN (${v.dependsOn.map(() => '?').join(',')}) AND state NOT IN ('Done', 'Cancelled')`).bind(...v.dependsOn).first());
  await db.batch([
    db.prepare(`INSERT INTO mc_tasks (id, title, campaign_id, deliverable_id, brand_id, assignee_id, reviewer_id, priority, due_date, effort_hours, state, required, criteria, recurrence, recurrence_id, notes, created_by, created_at, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, v.title, v.campaignId, v.deliverableId, v.brandId, v.assigneeId, v.reviewerId, v.priority, v.dueDate, v.effortHours,
      waiting ? 'Backlog' : 'Ready', v.required ? 1 : 0, v.criteria, v.recurrence, v.recurrence ? newId() : null, v.notes, a.m.id, t, a.m.id, t),
    ...[...new Set(v.dependsOn)].map(d => db.prepare('INSERT INTO mc_task_deps (task_id, depends_on_id) VALUES (?, ?)').bind(id, d)),
    histStmt(c, 'task', id, 'Created'),
    ...notice(c, v.assigneeId, 'Task assigned to you', v.title, v.dueDate ? `Due ${v.dueDate}` : '', 'my-work', `task-assigned:${id}:${v.assigneeId}`),
  ]);
  return c.json({ id }, 201);
});

const TASK_COLS: [keyof TaskIn, string][] = [['title', 'title'], ['campaignId', 'campaign_id'], ['deliverableId', 'deliverable_id'], ['brandId', 'brand_id'], ['assigneeId', 'assignee_id'],
  ['reviewerId', 'reviewer_id'], ['priority', 'priority'], ['dueDate', 'due_date'], ['effortHours', 'effort_hours'], ['criteria', 'criteria'], ['recurrence', 'recurrence'], ['notes', 'notes']];

mccOps.put('/tasks/:id', async c => {
  const a = await access(c);
  const task = await seeTask(c, a, c.req.param('id'));
  if (!task.canAct) fail(403, 'You can edit tasks assigned to you, those you review, and tasks for your brands.');
  const v = await body(c, taskIn.extend({ rev }));
  if (task.rev !== v.rev) fail(409, 'This task was changed by someone else since you opened it. Refresh and try again.');
  await checkTaskIn(c, a, v, task.id);
  const db = c.env.DB, t = nowIso();
  const before = await db.prepare('SELECT * FROM mc_tasks WHERE id = ?').bind(task.id).first<Row>();
  const after: Row = Object.fromEntries(TASK_COLS.map(([k, col]) => [col, v[k] as unknown]));
  after.required = v.required ? 1 : 0;
  const changes = diff(before!, after, [...TASK_COLS.map(([, col]) => col), 'required']);
  const oldDeps = (task.dependsOn as Row[]).map(d => String(d.id)).sort().join(','), newDeps = [...new Set(v.dependsOn)].sort().join(',');
  if (oldDeps !== newDeps) changes.dependencies = [oldDeps, newDeps];
  // A new unfinished dependency sends a ready task back to the backlog.
  let state = task.state;
  if (oldDeps !== newDeps && v.dependsOn.length && ['Ready', 'Backlog'].includes(state)) {
    const open = !!(await db.prepare(`SELECT 1 FROM mc_tasks WHERE id IN (${v.dependsOn.map(() => '?').join(',')}) AND state NOT IN ('Done', 'Cancelled')`).bind(...v.dependsOn).first());
    state = open ? 'Backlog' : 'Ready';
  }
  const reassigned = v.assigneeId !== before!.assignee_id;
  await db.batch([
    db.prepare(`UPDATE mc_tasks SET ${TASK_COLS.map(([, col]) => `${col} = ?`).join(', ')}, required = ?, state = ?, recurrence_id = COALESCE(recurrence_id, ?), updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
      .bind(...TASK_COLS.map(([k]) => v[k] as unknown), v.required ? 1 : 0, state, v.recurrence ? newId() : null, a.m.id, t, task.id, v.rev),
    db.prepare('DELETE FROM mc_task_deps WHERE task_id = ?').bind(task.id),
    ...[...new Set(v.dependsOn)].map(d => db.prepare('INSERT INTO mc_task_deps (task_id, depends_on_id) VALUES (?, ?)').bind(task.id, d)),
    ...(Object.keys(changes).length ? [histStmt(c, 'task', task.id, reassigned ? 'Reassigned' : 'Edited', changes)] : []),
    ...(reassigned ? [
      ...notice(c, v.assigneeId, 'Task assigned to you', v.title, `Reassigned by ${a.m.name}`, 'my-work', `task-assigned:${task.id}:${v.assigneeId}:${t}`),
      ...notice(c, before!.assignee_id, 'Task reassigned', v.title, `Moved to someone else by ${a.m.name}`, 'my-work', `task-unassigned:${task.id}:${t}`),
    ] : []),
  ]);
  return c.json({ ok: true, rev: v.rev + 1 });
});

const nextDue = (d: string, rule: string) => {
  if (rule === 'Weekly') return addDays(d, 7);
  if (rule === 'Every 2 weeks') return addDays(d, 14);
  const [y, m, day] = d.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(day, last))).toISOString().slice(0, 10);
};

const taskStateIn = z.object({
  to: z.enum(TASK_STATES), reason: text(1000), evidence: text(2000), waive: z.boolean().default(false),
  blockerOwnerId: z.string().nullable().default(null), reviewDate: optDate, override: text(1000),
});

mccOps.post('/tasks/:id/state', async c => {
  const a = await access(c);
  const task = await seeTask(c, a, c.req.param('id'));
  if (!task.canAct) fail(403, 'You can update tasks assigned to you, those you review, and tasks for your brands.');
  const v = await body(c, taskStateIn);
  const db = c.env.DB, t = nowIso(), from = task.state;
  if (from === v.to) return c.json({ ok: true });
  if (from === 'Done' || from === 'Cancelled') {
    if (!isEditor(a)) fail(403, 'Only a manager or the executive can reopen a finished task.');
    if (!v.reason) fail(400, 'Give the reason for reopening.');
  }
  const extra: string[] = [], args: unknown[] = [];
  let action = `${from} → ${v.to}`;
  const isReviewer = isEditor(a) || task.reviewerId === a.m.id;
  if (['Ready', 'In progress', 'Review', 'Done'].includes(v.to) && task.waiting && v.to !== 'Done') {
    if (!v.override) fail(409, `Waiting on: ${(task.dependsOn as Row[]).filter(d => d.state !== 'Done' && d.state !== 'Cancelled').map(d => d.title).join(', ')}. A manager can override with a reason.`);
    if (!isEditor(a)) fail(403, 'Only a manager or the executive can override a dependency.');
    extra.push('override_reason = ?'); args.push(v.override); action += ` (dependency overridden: ${v.override})`;
  }
  if (v.to === 'Done' && task.waiting) fail(409, 'This task is still waiting on another task. Finish or cancel that one first.');
  if (v.to === 'Blocked') {
    if (!v.reason || !v.blockerOwnerId || !v.reviewDate) fail(400, 'A blocked task needs the reason, who owns the blocker, and when to look at it again.');
    await checkPerson(c, v.blockerOwnerId, 'blocker owner');
    extra.push('blocked_reason = ?', 'blocker_owner_id = ?', 'blocked_review_date = ?'); args.push(v.reason, v.blockerOwnerId, v.reviewDate);
    action = `Blocked: ${v.reason}`;
  } else if (from === 'Blocked') { extra.push("blocked_reason = ''", 'blocker_owner_id = NULL', "blocked_review_date = ''"); }
  if (v.to === 'Changes requested') {
    if (!isReviewer) fail(403, 'Only the reviewer or a manager can ask for changes.');
    if (!v.reason) fail(400, 'Say what needs to change.');
    action = `Changes requested: ${v.reason}`;
  }
  if (v.to === 'Done') {
    if (task.reviewerId && from !== 'Review' && !isReviewer) fail(409, 'This task has a reviewer: send it for review first.');
    if (task.reviewerId && !isReviewer) fail(403, 'The reviewer or a manager marks it done.');
    if (!v.evidence && !String(task.evidence ?? '') && !v.waive) fail(400, 'Attach evidence (a link or note) before marking it done, or have the reviewer waive it.');
    if (v.waive && !isReviewer) fail(403, 'Only the reviewer or a manager can waive evidence.');
    extra.push('completed_at = ?'); args.push(t);
    if (v.evidence) { extra.push('evidence = ?'); args.push(v.evidence); }
    if (v.waive && !v.evidence) { extra.push('evidence_waived_by = ?'); args.push(a.m.id); action += ' (evidence waived)'; }
  } else if (from === 'Done') extra.push('completed_at = NULL');
  if (v.to === 'Cancelled') {
    if (!v.reason) fail(400, 'Give the reason for cancelling.');
    extra.push('cancel_reason = ?'); args.push(v.reason); action = `Cancelled: ${v.reason}`;
  }
  if (v.to === 'Review' && v.evidence) { extra.push('evidence = ?'); args.push(v.evidence); }
  if (from === 'Done' || from === 'Cancelled') action = `Reopened: ${v.reason}`;
  const stmts: Stmt[] = [
    db.prepare(`UPDATE mc_tasks SET state = ?${extra.length ? ', ' + extra.join(', ') : ''}, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`).bind(v.to, ...args, a.m.id, t, task.id, task.rev),
    histStmt(c, 'task', task.id, action, { state: [from, v.to] }),
  ];
  if (v.to === 'Review') stmts.push(...notice(c, task.reviewerId, 'Task to review', task.title, `From ${a.m.name}`, 'my-work', `task-review:${task.id}:${t}`));
  if (v.to === 'Changes requested') stmts.push(...notice(c, task.assigneeId, 'Changes requested', task.title, v.reason, 'my-work', `task-changes:${task.id}:${t}`));
  if (v.to === 'Blocked') stmts.push(...notice(c, v.blockerOwnerId, 'You own a blocker', task.title, v.reason, 'my-work', `task-blocker:${task.id}:${t}`));
  if (v.to === 'Done' || v.to === 'Cancelled') {
    // Release the tasks that were waiting only on this one.
    const { results: waiting } = await db.prepare(`SELECT t.id, t.title, t.assignee_id FROM mc_tasks t JOIN mc_task_deps d ON d.task_id = t.id WHERE d.depends_on_id = ? AND t.state = 'Backlog'
      AND NOT EXISTS (SELECT 1 FROM mc_task_deps d2 JOIN mc_tasks p ON p.id = d2.depends_on_id WHERE d2.task_id = t.id AND p.id <> ? AND p.state NOT IN ('Done', 'Cancelled'))`).bind(task.id, task.id).all<Row>();
    for (const w of waiting) {
      stmts.push(db.prepare("UPDATE mc_tasks SET state = 'Ready', updated_at = ?, rev = rev + 1 WHERE id = ? AND state = 'Backlog'").bind(t, w.id));
      stmts.push(histStmt(c, 'task', String(w.id), `Ready: “${task.title}” is ${v.to === 'Done' ? 'done' : 'cancelled'}`, { state: ['Backlog', 'Ready'] }));
      stmts.push(...notice(c, w.assignee_id, 'Ready to start', String(w.title), `“${task.title}” is ${v.to === 'Done' ? 'done' : 'cancelled'}`, 'my-work', `task-released:${w.id}`));
    }
    // Recurring: the next occurrence, unless its brand or campaign has stopped.
    const row = await db.prepare('SELECT * FROM mc_tasks WHERE id = ?').bind(task.id).first<Row>();
    if (row!.recurrence && row!.due_date && from !== 'Done' && from !== 'Cancelled') {
      const camp = row!.campaign_id ? await db.prepare('SELECT stage FROM campaigns WHERE id = ?').bind(row!.campaign_id).first<{ stage: string }>() : null;
      const stopped = (camp && ['Completed', 'Cancelled', 'Archived'].includes(camp.stage)) || (row!.brand_id && !brandLive(a, String(row!.brand_id)));
      const due = nextDue(String(row!.due_date), String(row!.recurrence));
      const exists = await db.prepare('SELECT 1 FROM mc_tasks WHERE recurrence_id = ? AND due_date = ?').bind(row!.recurrence_id, due).first();
      if (!stopped && !exists) {
        const nid = newId();
        stmts.push(db.prepare(`INSERT INTO mc_tasks (id, title, campaign_id, brand_id, assignee_id, reviewer_id, priority, due_date, effort_hours, state, required, criteria, recurrence, recurrence_id, notes, created_by, created_at, updated_by, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Ready', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(nid, row!.title, row!.campaign_id, row!.brand_id, row!.assignee_id, row!.reviewer_id, row!.priority, due,
          row!.effort_hours, row!.required, row!.criteria, row!.recurrence, row!.recurrence_id, row!.notes, a.m.id, t, a.m.id, t));
        stmts.push(histStmt(c, 'task', nid, `Next ${String(row!.recurrence).toLowerCase()} occurrence`));
      }
    }
  }
  const res = await db.batch(stmts);
  if (!res[0].meta.changes) fail(409, 'This task was changed by someone else since you opened it. Refresh and try again.');
  return c.json({ ok: true });
});

mccOps.get('/tasks/:id', async c => {
  const a = await access(c);
  const task = await seeTask(c, a, c.req.param('id'));
  return c.json({ task, history: await historyFor(c, 'task', task.id) });
});

/* ---------------- Content and deliverables ---------------- */

const contentIn = z.object({
  title: z.string().trim().min(1, 'is required').max(200), campaignId: z.string().nullable().default(null), brandId: z.string().min(1, 'Choose the brand.'),
  audience: text(500), purpose: text(1000), coreMessage: text(2000), cta: text(300), sources: text(2000), format: text(120), proposedDate: optDate,
  ownerId: z.string().nullable().default(null), writerId: z.string().nullable().default(null), designerId: z.string().nullable().default(null),
  sensitive: z.array(z.enum(SENSITIVE_FLAGS)).default([]),
});
type ContentIn = z.infer<typeof contentIn>;
const CONTENT_COLS: [keyof ContentIn, string][] = [['title', 'title'], ['campaignId', 'campaign_id'], ['brandId', 'brand_id'], ['audience', 'audience'], ['purpose', 'purpose'],
  ['coreMessage', 'core_message'], ['cta', 'cta'], ['sources', 'sources'], ['format', 'format'], ['proposedDate', 'proposed_date'], ['ownerId', 'owner_id'], ['writerId', 'writer_id'], ['designerId', 'designer_id']];

async function checkContentIn(c: Context<AppEnv>, a: Access, v: ContentIn) {
  seeBrand(a, v.brandId);
  if (v.campaignId) {
    const ca = await seeCampaign(c, a, v.campaignId);
    if (['Completed', 'Cancelled', 'Archived'].includes(ca.stage)) fail(409, `That campaign is ${ca.stage.toLowerCase()}.`);
    // Content for a jurisdiction must sit inside one of the campaign's brands (Alberta content can't ride on an Ontario campaign).
    const allowed = new Set(ca.brandIds.flatMap(id => descendantsOf(a, id)));
    if (!allowed.has(v.brandId)) fail(400, `Choose one of the campaign’s brands (${ca.brandIds.map(b => pathOf(a, b)).join('; ')}) or something under them.`);
  }
  if (!inScope(a, [v.brandId])) fail(403, 'You can add content only for the brands you are assigned to.');
  for (const [p, w] of [[v.ownerId, 'owner'], [v.writerId, 'writer'], [v.designerId, 'designer / editor']] as const) await checkPerson(c, p, w);
  noSecrets([v.coreMessage, v.sources, v.purpose]);
}
export const descendantsOf = (a: Access, id: string) => { const out = [id]; for (let i = 0; i < out.length; i++) for (const b of a.brands) if (b.parent_id === out[i]) out.push(b.id); return out; };

type Content = Row & { id: string; brand_id: string; campaign_id: string | null; sensitive: string; owner_id: string | null; rev: number; status: string };
async function seeContent(c: Context<AppEnv>, a: Access, id: string) {
  const r = await c.env.DB.prepare(`SELECT co.*, o.name AS owner_name, w.name AS writer_name, d.name AS designer_name, ca.name AS campaign_name, ca.stage AS campaign_stage, ca.practice_area
    FROM mc_content co LEFT JOIN members o ON o.id = co.owner_id LEFT JOIN members w ON w.id = co.writer_id LEFT JOIN members d ON d.id = co.designer_id
    LEFT JOIN campaigns ca ON ca.id = co.campaign_id WHERE co.id = ?`).bind(id).first<Content>();
  if (!r || !a.visible(r.brand_id)) fail(404, 'Content not found.');
  return r!;
}
const canEditContent = (a: Access, co: Content) => isEditor(a) || co.owner_id === a.m.id || co.writer_id === a.m.id || co.designer_id === a.m.id || inScope(a, [co.brand_id]);

mccOps.post('/content', async c => {
  const a = await access(c);
  const v = await body(c, contentIn);
  await checkContentIn(c, a, v);
  const id = newId(), t = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO mc_content (id, ${CONTENT_COLS.map(([, col]) => col).join(', ')}, sensitive, created_by, created_at, updated_by, updated_at) VALUES (?, ${CONTENT_COLS.map(() => '?').join(', ')}, ?, ?, ?, ?, ?)`)
      .bind(id, ...CONTENT_COLS.map(([k]) => v[k] as unknown), JSON.stringify(v.sensitive), a.m.id, t, a.m.id, t),
    histStmt(c, 'content', id, 'Brief created'),
    ...[v.ownerId, v.writerId, v.designerId].filter((x, i, arr) => x && arr.indexOf(x) === i).flatMap(p => notice(c, p, 'Content assigned to you', v.title, 'New content brief', `mc-content/${id}`, `content-assigned:${id}:${p}`)),
  ]);
  return c.json({ id }, 201);
});

mccOps.put('/content/:id', async c => {
  const a = await access(c);
  const co = await seeContent(c, a, c.req.param('id'));
  if (!canEditContent(a, co)) fail(403, 'You can edit content you own, write or design, or content for your brands.');
  const v = await body(c, contentIn.extend({ rev, status: z.enum(['Active', 'Complete', 'Cancelled']).default('Active'), cancelReason: text(500) }));
  if (co.rev !== v.rev) fail(409, 'This content was changed by someone else since you opened it. Refresh and try again.');
  await checkContentIn(c, a, v);
  if (v.status === 'Cancelled' && !v.cancelReason) fail(400, 'Give the reason for cancelling.');
  if (v.status === 'Complete' && co.status !== 'Complete') {
    // A parent item completes only when every required channel deliverable is verified or cancelled (each keeps its own deadline).
    const open = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM mc_deliverables WHERE content_id = ? AND required = 1 AND stage NOT IN ('Published – verified', 'Performance reviewed', 'Cancelled')`).bind(co.id).first<{ n: number }>();
    if (Number(open?.n)) fail(409, `${open!.n} required deliverable${open!.n === 1 ? ' is' : 's are'} still open. Verify or cancel ${open!.n === 1 ? 'it' : 'them'} first.`);
  }
  const after: Row = Object.fromEntries(CONTENT_COLS.map(([k, col]) => [col, v[k] as unknown]));
  after.status = v.status;
  const changes = diff(co, after, [...CONTENT_COLS.map(([, col]) => col), 'status']);
  if (JSON.stringify(json(co.sensitive, [])) !== JSON.stringify(v.sensitive)) changes.sensitive = [co.sensitive, JSON.stringify(v.sensitive)];
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE mc_content SET ${CONTENT_COLS.map(([, col]) => `${col} = ?`).join(', ')}, sensitive = ?, status = ?, cancel_reason = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
      .bind(...CONTENT_COLS.map(([k]) => v[k] as unknown), JSON.stringify(v.sensitive), v.status, v.cancelReason, a.m.id, nowIso(), co.id, v.rev),
    ...(Object.keys(changes).length ? [histStmt(c, 'content', co.id, 'Edited', changes)] : []),
  ]);
  return c.json({ ok: true, rev: v.rev + 1 });
});

type Deliverable = Row & { id: string; content_id: string; channel_id: string; brand_id: string; stage: string; version: number; rev: number; owner_id: string | null; scheduled_at: string; published_url: string };

/** What stands between this deliverable and scheduling. Empty = it may be scheduled. */
async function scheduleProblems(c: Context<AppEnv>, a: Access, d: Deliverable, co: Content) {
  const db = c.env.DB, out: string[] = [];
  const sensitive = [...json<string[]>(co.sensitive, [])];
  let campaign: Campaign | null = null;
  if (co.campaign_id) {
    campaign = (await loadCampaigns(c, a, 'WHERE ca.id = ?', [co.campaign_id]))[0] ?? null;
    if (campaign) sensitive.push(...json<string[]>(campaign.sensitive, []));
    if (campaign && !['Approved', 'In progress'].includes(campaign.stage)) out.push(`The campaign is ${campaign.stage.toLowerCase()}; it must be approved and not blocked.`);
    if (campaign) out.push(...await specialistProblems(db, campaign));
  }
  if (!d.version) out.push('No copy has been drafted yet.');
  const { results: aps } = await db.prepare("SELECT kind FROM mc_approvals WHERE target_type = 'deliverable' AND target_id = ? AND version = ? AND decision = 'Approved'").bind(d.id, d.version).all<{ kind: string }>();
  if (d.version && !aps.some(x => x.kind === 'Final approval')) out.push(`Version ${d.version} has no final approval.`);
  if (d.version && sensitive.length && !aps.some(x => x.kind === 'Compliance review')) out.push(`Version ${d.version} needs a compliance review (${[...new Set(sensitive)].join(', ')}).`);
  const ch = await db.prepare('SELECT status, verified_at, platform FROM mc_channels WHERE id = ?').bind(d.channel_id).first<Row>();
  if (ch?.status !== 'Active') out.push(`The ${ch?.platform} channel isn’t active (${ch?.status}).`);
  else if (!ch?.verified_at) out.push(`The ${ch?.platform} channel hasn’t been verified.`);
  const { results: links } = await db.prepare('SELECT brand_id FROM mc_brand_channels WHERE channel_id = ?').bind(d.channel_id).all<{ brand_id: string }>();
  const line: string[] = []; for (let b = a.byId.get(d.brand_id); b; b = b.parent_id ? a.byId.get(b.parent_id) : undefined) line.push(b.id);
  if (!links.some(l => line.includes(l.brand_id))) out.push(`That channel isn’t linked to ${pathOf(a, d.brand_id)} or a brand above it.`);
  if (touchesJurisdiction(a, [d.brand_id])) {
    if (!campaign) out.push('Legal content for a jurisdiction must belong to an approved campaign with a practice area.');
    else out.push(...legalProblems(a, [d.brand_id], campaign.practice_area));
  } else if (!brandLive(a, d.brand_id)) out.push(`${pathOf(a, d.brand_id)} is paused or archived.`);
  return out;
}

async function loadDeliverables(c: Context<AppEnv>, a: Access, co: Content) {
  const db = c.env.DB;
  const { results } = await db.prepare(`SELECT d.*, o.name AS owner_name, vb.name AS verified_by_name, ch.platform, ch.account_name, ch.handle, ch.url AS channel_url, ch.status AS channel_status
    FROM mc_deliverables d JOIN mc_channels ch ON ch.id = d.channel_id LEFT JOIN members o ON o.id = d.owner_id LEFT JOIN members vb ON vb.id = d.verified_by WHERE d.content_id = ? ORDER BY ch.platform`).bind(co.id).all<Deliverable>();
  const ids = results.map(r => r.id);
  if (!ids.length) return [];
  const marks = ids.map(() => '?').join(',');
  const { results: versions } = await db.prepare(`SELECT v.*, m.name AS created_by_name FROM mc_versions v LEFT JOIN members m ON m.id = v.created_by WHERE v.deliverable_id IN (${marks}) ORDER BY v.version DESC`).bind(...ids).all<Row>();
  const { results: aps } = await db.prepare(`SELECT ap.*, r.name AS reviewer_name, q.name AS requested_by_name, x.name AS decided_by_name FROM mc_approvals ap LEFT JOIN members r ON r.id = ap.reviewer_id
    LEFT JOIN members q ON q.id = ap.requested_by LEFT JOIN members x ON x.id = ap.decided_by WHERE ap.target_type = 'deliverable' AND ap.target_id IN (${marks}) ORDER BY ap.requested_at DESC`).bind(...ids).all<Row>();
  const prog = await taskProgress(db, 'deliverable_id', ids);
  const out: (Row & { brandId: string; approvals: Row[] })[] = [];
  for (const d of results) {
    if (!a.visible(d.brand_id)) continue;
    out.push({
      ...toApi<Row>(d), required: !!d.required, brandPath: pathOf(a, d.brand_id),
      versions: versions.filter(v => v.deliverable_id === d.id).map(v => toApi(v)),
      approvals: aps.filter(x => x.target_id === d.id).map(x => toApi(x)),
      problems: DONE_DELIVERABLE_STAGES.includes(d.stage) || ['Scheduled', 'Published – unverified'].includes(d.stage) ? [] : await scheduleProblems(c, a, d, co),
      tasks: prog.get(d.id) ?? { done: 0, total: 0, open: 0, overdue: 0 },
    } as unknown as Row & { brandId: string; approvals: Row[] });
  }
  return out;
}

mccOps.get('/content', async c => {
  const a = await access(c);
  const { results } = await c.env.DB.prepare(`SELECT co.id, co.number, co.title, co.brand_id, co.campaign_id, co.status, co.proposed_date, co.owner_id, o.name AS owner_name, ca.name AS campaign_name,
      (SELECT COUNT(*) FROM mc_deliverables d WHERE d.content_id = co.id AND d.stage <> 'Cancelled') AS deliverables,
      (SELECT COUNT(*) FROM mc_deliverables d WHERE d.content_id = co.id AND d.stage IN ('Published – verified', 'Performance reviewed')) AS done
    FROM mc_content co LEFT JOIN members o ON o.id = co.owner_id LEFT JOIN campaigns ca ON ca.id = co.campaign_id ORDER BY co.status <> 'Active', co.proposed_date = '', co.proposed_date, co.title`).all<Row>();
  return c.json({ content: results.filter(r => a.visible(String(r.brand_id))).map(r => ({ ...toApi<Row>(r), brandPath: pathOf(a, String(r.brand_id)) })) });
});

mccOps.get('/content/:id', async c => {
  const a = await access(c);
  const co = await seeContent(c, a, c.req.param('id'));
  const s = await loadSettings(c.env.DB);
  const deliverables = await loadDeliverables(c, a, co);
  const campaign = co.campaign_id ? (await loadCampaigns(c, a, 'WHERE ca.id = ?', [co.campaign_id]))[0] : null;
  const sens = [...json<string[]>(co.sensitive, []), ...json<string[]>(campaign?.sensitive, [])];
  return c.json({
    content: { ...toApi<Row>(co), sensitive: json(co.sensitive, []), brandPath: pathOf(a, co.brand_id) },
    deliverables: deliverables.map(d => ({
      ...d,
      canDecide: (d.approvals as Row[]).filter(x => x.decision === 'Pending').map(x => ({ id: x.id, ok: canDecide(a, { ...x, reviewer_id: x.reviewerId, requested_by: x.requestedBy, delegated_by: x.delegatedBy } as Row, { budgetCents: 0, sensitive: sens, jurisdiction: touchesJurisdiction(a, [String(d.brandId)]), brandIds: [String(d.brandId)] }, s) })),
    })),
    tasks: await loadTasks(c, a, `WHERE t.deliverable_id IN (SELECT id FROM mc_deliverables WHERE content_id = ?)`, [co.id]),
    history: await historyFor(c, 'content', co.id),
    canEdit: canEditContent(a, co),
  });
});

mccOps.post('/content/:id/deliverables', async c => {
  const a = await access(c);
  const co = await seeContent(c, a, c.req.param('id'));
  if (!canEditContent(a, co)) fail(403, 'You can add deliverables only to content you work on.');
  if (co.status !== 'Active') fail(409, 'This content is closed.');
  const v = await body(c, z.object({ channelId: z.string(), brandId: z.string().nullable().default(null), ownerId: z.string().nullable().default(null), dueDate: optDate, required: z.boolean().default(true),
    timezone: z.string().trim().min(1).max(60).default('America/Toronto'), utmCampaign: text(120), utmContent: text(120) }));
  const brandId = v.brandId ?? co.brand_id;
  seeBrand(a, brandId);
  if (!descendantsOf(a, co.brand_id).includes(brandId)) fail(400, `Choose ${pathOf(a, co.brand_id)} or a market under it.`);
  const ch = await c.env.DB.prepare('SELECT id, platform, status FROM mc_channels WHERE id = ?').bind(v.channelId).first<Row>();
  if (!ch || ch.status === 'Archived') fail(400, 'Choose a channel that isn’t archived.');
  if (await c.env.DB.prepare('SELECT 1 FROM mc_deliverables WHERE content_id = ? AND channel_id = ? AND brand_id = ? AND stage <> \'Cancelled\'').bind(co.id, v.channelId, brandId).first()) fail(409, 'This content already has a deliverable for that channel and brand.');
  await checkPerson(c, v.ownerId, 'owner');
  const id = newId(), t = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO mc_deliverables (id, content_id, channel_id, brand_id, owner_id, due_date, required, timezone, utm_campaign, utm_content, created_by, created_at, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, co.id, v.channelId, brandId, v.ownerId ?? co.owner_id, v.dueDate, v.required ? 1 : 0, v.timezone, v.utmCampaign, v.utmContent, a.m.id, t, a.m.id, t),
    histStmt(c, 'content', co.id, `Added deliverable: ${ch!.platform} for ${pathOf(a, brandId)}`),
    ...notice(c, v.ownerId, 'Deliverable assigned to you', `${co.title} · ${ch!.platform}`, v.dueDate ? `Due ${v.dueDate}` : '', `mc-content/${co.id}`, `deliverable-assigned:${id}:${v.ownerId}`),
  ]);
  return c.json({ id }, 201);
});

async function seeDeliverable(c: Context<AppEnv>, a: Access, id: string) {
  const d = await c.env.DB.prepare('SELECT d.*, ch.platform FROM mc_deliverables d JOIN mc_channels ch ON ch.id = d.channel_id WHERE d.id = ?').bind(id).first<Deliverable>();
  if (!d || !a.visible(d.brand_id)) fail(404, 'Deliverable not found.');
  const co = await seeContent(c, a, d!.content_id);
  return { d: d!, co };
}

/** A new draft of the copy and creative. Any approval of an earlier version no longer counts. */
mccOps.post('/deliverables/:id/versions', async c => {
  const a = await access(c);
  const { d, co } = await seeDeliverable(c, a, c.req.param('id'));
  if (!(canEditContent(a, co) || d.owner_id === a.m.id)) fail(403, 'You can draft only deliverables you work on.');
  if (['Published – unverified', 'Published – verified', 'Performance reviewed', 'Cancelled'].includes(d.stage)) fail(409, `This deliverable is ${d.stage.toLowerCase()}. Published posts are corrected through an incident, not a new draft.`);
  const v = await body(c, z.object({ copy: text(20000), assetLink: httpsUrl, altText: text(2000), linkUrl: httpsUrl, note: text(500), rev }));
  if (d.rev !== v.rev) fail(409, 'This deliverable was changed by someone else since you opened it. Refresh and try again.');
  if (!v.copy && !v.assetLink) fail(400, 'Add the copy or a link to the creative.');
  noSecrets([v.copy, v.note]);
  const db = c.env.DB, t = nowIso(), next = d.version + 1;
  const wasApprovedOrPending = !PRODUCTION_STAGES.includes(d.stage) && d.stage !== 'Failed';
  const stage = d.stage === 'Brief' || wasApprovedOrPending ? 'Draft copy' : d.stage;
  const stmts: Stmt[] = [
    db.prepare('INSERT INTO mc_versions (id, deliverable_id, version, copy, asset_link, alt_text, link_url, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(newId(), d.id, next, v.copy, v.assetLink, v.altText, v.linkUrl, v.note, a.m.id, t),
    db.prepare('UPDATE mc_deliverables SET version = ?, stage = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?').bind(next, stage, a.m.id, t, d.id, v.rev),
    db.prepare("UPDATE mc_approvals SET decision = 'Superseded', decided_at = ?, comment = ? WHERE target_type = 'deliverable' AND target_id = ? AND decision IN ('Pending', 'Approved')")
      .bind(t, `Replaced by version ${next}`, d.id),
    histStmt(c, 'deliverable', d.id, d.stage === 'Scheduled' ? `Version ${next} drafted while scheduled: update or remove the scheduled post in SocialPilot` : `Version ${next} drafted`, { version: [d.version, next], stage: [d.stage, stage] }),
  ];
  if (d.stage === 'Scheduled') stmts.push(...notice(c, d.owner_id, 'Scheduled post needs updating', `${co.title} · ${d.platform}`, 'A new version replaced the approved one. Update or remove it in SocialPilot.', `mc-content/${co.id}`, `resched:${d.id}:${next}`));
  await db.batch(stmts);
  return c.json({ ok: true, version: next });
});

const actionIn = z.object({
  action: z.enum(['stage', 'request', 'schedule', 'published', 'verify', 'fail', 'retry', 'results', 'cancel', 'edit']),
  rev,
  stage: z.enum(['Brief', 'Draft copy', 'Creative']).optional(),
  kind: z.enum(APPROVAL_KINDS).optional(), reviewerId: z.string().nullable().default(null), dueDate: optDate, note: text(1000),
  scheduledAt: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'must be a date and time'), z.literal('')]).default(''), externalId: text(300),
  publishedUrl: httpsUrl, reason: text(1000), results: text(4000), confirmNoDuplicate: z.boolean().default(false),
  ownerId: z.string().nullable().optional(), required: z.boolean().optional(),
});

mccOps.post('/deliverables/:id/action', async c => {
  const a = await access(c);
  const { d, co } = await seeDeliverable(c, a, c.req.param('id'));
  if (!(canEditContent(a, co) || d.owner_id === a.m.id)) fail(403, 'You can act only on deliverables you work on.');
  const v = await body(c, actionIn);
  if (d.rev !== v.rev) fail(409, 'This deliverable was changed by someone else since you opened it. Refresh and try again.');
  const db = c.env.DB, t = nowIso(), from = d.stage, title = `${co.title} · ${d.platform}`;
  const stmts: Stmt[] = [];
  let to = from;
  const set = (stage: string, extra = '', ...args: unknown[]) => (to = stage, stmts.push(db.prepare(`UPDATE mc_deliverables SET stage = ?${extra}, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`).bind(stage, ...args, a.m.id, t, d.id, d.rev)));
  let action = '';
  switch (v.action) {
    case 'edit': {
      if (v.ownerId !== undefined) await checkPerson(c, v.ownerId, 'owner');
      const owner = v.ownerId === undefined ? d.owner_id : v.ownerId, req = v.required === undefined ? !!d.required : v.required;
      if (req === false && !isEditor(a) && d.required) fail(403, 'Only a manager or the executive can make a deliverable optional.');
      set(from, ', owner_id = ?, due_date = ?, required = ?', owner, v.dueDate || d.due_date, req ? 1 : 0);
      action = 'Edited';
      if (owner !== d.owner_id) stmts.push(...notice(c, owner, 'Deliverable assigned to you', title, '', `mc-content/${co.id}`, `deliverable-assigned:${d.id}:${owner}`), ...notice(c, d.owner_id, 'Deliverable reassigned', title, `Moved by ${a.m.name}`, `mc-content/${co.id}`, `deliverable-unassigned:${d.id}:${t}`));
      break;
    }
    case 'stage':
      if (!PRODUCTION_STAGES.includes(from) || !v.stage) fail(409, 'Production stages can be changed only before review.');
      set(v.stage!); action = `Stage: ${v.stage}`; break;
    case 'request': {
      if (!v.kind) fail(400, 'Choose the kind of review.');
      if (!d.version) fail(400, 'Draft the copy or creative first.');
      if (['Scheduled', 'Published – unverified', 'Published – verified', 'Performance reviewed', 'Cancelled', 'Ready to schedule'].includes(from)) fail(409, `This deliverable is ${from.toLowerCase()}.`);
      if (await db.prepare("SELECT 1 FROM mc_approvals WHERE target_type = 'deliverable' AND target_id = ? AND kind = ? AND version = ? AND decision IN ('Pending', 'Approved')").bind(d.id, v.kind, d.version).first())
        fail(409, `Version ${d.version} already has a ${v.kind!.toLowerCase()} pending or approved.`);
      await checkPerson(c, v.reviewerId, 'reviewer');
      const apId = newId();
      stmts.push(db.prepare(`INSERT INTO mc_approvals (id, target_type, target_id, version, kind, reviewer_id, requested_by, requested_at, due_date, note) VALUES (?, 'deliverable', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(apId, d.id, d.version, v.kind, v.reviewerId, a.m.id, t, v.dueDate, v.note));
      set(v.kind!);
      action = `${v.kind} requested for version ${d.version}`;
      const s = await loadSettings(db);
      const sens = json<string[]>(co.sensitive, []).length > 0 || touchesJurisdiction(a, [d.brand_id]);
      const to = v.reviewerId ? [v.reviewerId] : v.kind === 'Internal review' ? await approvers(c, true) : await approvers(c, v.kind === 'Final approval' && s.routineContent && !sens);
      for (const p of to) stmts.push(...notice(c, p, `${v.kind} requested`, title, `Version ${d.version}, from ${a.m.name}`, 'approvals', `approval:${apId}`));
      break;
    }
    case 'schedule': {
      if (!['Ready to schedule', 'Failed'].includes(from) && !(from === 'Scheduled')) fail(409, 'Only an approved deliverable can be scheduled.');
      if (!v.scheduledAt) fail(400, 'Give the publication date and time.');
      const problems = await scheduleProblems(c, a, d, co);
      if (problems.length) fail(409, problems.join(' '));
      if (from === 'Failed' && !v.confirmNoDuplicate) fail(409, 'Check that the failed post isn’t already live before scheduling it again.');
      // One external post per deliverable: the same SocialPilot post ID can't be recorded twice on a channel.
      if (v.externalId && await db.prepare('SELECT 1 FROM mc_deliverables WHERE external_id = ? AND channel_id = ? AND id <> ?').bind(v.externalId, d.channel_id, d.id).first())
        fail(409, 'That post ID is already recorded on another deliverable for this channel.');
      set('Scheduled', ", scheduled_at = ?, external_id = ?, failure_reason = ''", v.scheduledAt, v.externalId);
      action = `Scheduled for ${v.scheduledAt.replace('T', ' ')} (${d.timezone})${v.externalId ? `, ${v.externalId}` : ''}`;
      break;
    }
    case 'published':
      if (from !== 'Scheduled') fail(409, 'Mark it published once it is scheduled.');
      if (!v.publishedUrl) fail(400, 'Give the public link.');
      set('Published – unverified', ', published_url = ?, published_at = ?', v.publishedUrl, t); action = `Published: ${v.publishedUrl}`; break;
    case 'verify':
      if (from !== 'Published – unverified') fail(409, 'Verify a post after it is marked published.');
      set('Published – verified', ', verified_at = ?, verified_by = ?', t, a.m.id); action = 'Verified the public post (link, caption, creative and accessibility)'; break;
    case 'fail':
      if (!['Scheduled', 'Published – unverified'].includes(from)) fail(409, 'Only a scheduled or published post can be marked failed.');
      if (!v.reason) fail(400, 'Say what went wrong.');
      set('Failed', ', failure_reason = ?', v.reason); action = `Failed: ${v.reason}`;
      stmts.push(...notice(c, d.owner_id, 'Post failed', title, v.reason, `mc-content/${co.id}`, `failed:${d.id}:${t}`));
      break;
    case 'retry':
      if (from !== 'Failed') fail(409, 'Only a failed post can be retried.');
      if (!v.confirmNoDuplicate) fail(400, 'Confirm the failed post isn’t already live, so it isn’t posted twice.');
      set('Ready to schedule'); action = 'Retry: confirmed no duplicate post is live'; break;
    case 'results':
      if (from !== 'Published – verified' && from !== 'Performance reviewed') fail(409, 'Record results once the post is verified.');
      if (!v.results) fail(400, 'Record the results with their source and date.');
      set('Performance reviewed', ', results = ?', v.results); action = 'Results recorded'; break;
    case 'cancel':
      if (from === 'Cancelled') fail(409, 'Already cancelled.');
      if (!v.reason) fail(400, 'Give the reason for cancelling.');
      set('Cancelled', ', cancel_reason = ?', v.reason); action = `Cancelled: ${v.reason}`;
      stmts.push(db.prepare("UPDATE mc_approvals SET decision = 'Withdrawn', decided_at = ? WHERE target_type = 'deliverable' AND target_id = ? AND decision = 'Pending'").bind(t, d.id));
      break;
  }
  stmts.push(histStmt(c, 'deliverable', d.id, action, to !== from ? { stage: [from, to] } : {}));
  stmts.push(histStmt(c, 'content', co.id, `${d.platform}: ${action}`));
  await db.batch(stmts);
  return c.json({ ok: true });
});

mccOps.get('/deliverables/:id/history', async c => {
  const a = await access(c);
  const { d } = await seeDeliverable(c, a, c.req.param('id'));
  return c.json({ history: await historyFor(c, 'deliverable', d.id) });
});

/* ---------------- Approvals ---------------- */

type DecideCtx = { budgetCents: number; sensitive: string[]; jurisdiction: boolean; brandIds: string[] };
/** Who may decide: the executive always; a delegate the executive named; managers only for what is delegated and routine. */
export function canDecide(a: Access, ap: Row, ctx: DecideCtx, s: Settings) {
  if (a.role === 'Executive') return true;
  if (ap.requested_by === a.m.id) return false;   // nobody approves their own request (except the executive)
  if (ap.delegated_by && ap.reviewer_id === a.m.id) return true;
  const routine = !ctx.sensitive.length && !ctx.jurisdiction;
  switch (ap.kind) {
    case 'Campaign approval': return a.role === 'Manager' && s.campaignLimitCents !== null && ctx.budgetCents <= s.campaignLimitCents && routine;
    case 'Final approval': return a.role === 'Manager' && s.routineContent && routine;
    case 'Compliance review': return false;
    default: return a.role === 'Manager' || ap.reviewer_id === a.m.id || (a.role === 'Reviewer' && ctx.brandIds.some(id => a.scope.has(id)));
  }
}

export async function approvalContext(c: Context<AppEnv>, a: Access, ap: Row) {
  if (ap.target_type === 'campaign') {
    const ca = (await loadCampaigns(c, a, 'WHERE ca.id = ?', [ap.target_id]))[0];
    if (!ca) return null;
    return { title: String(ca.name), link: `campaign/${ca.id}`, campaign: ca, ctx: { budgetCents: Number(ca.budget_cents), sensitive: json<string[]>(ca.sensitive, []), jurisdiction: touchesJurisdiction(a, ca.brandIds), brandIds: ca.brandIds } };
  }
  const d = await c.env.DB.prepare('SELECT d.*, ch.platform, ch.account_name, ch.handle FROM mc_deliverables d JOIN mc_channels ch ON ch.id = d.channel_id WHERE d.id = ?').bind(ap.target_id).first<Deliverable>();
  if (!d || !a.visible(d.brand_id)) return null;
  const co = await c.env.DB.prepare('SELECT co.*, ca.sensitive AS campaign_sensitive, ca.name AS campaign_name FROM mc_content co LEFT JOIN campaigns ca ON ca.id = co.campaign_id WHERE co.id = ?').bind(d.content_id).first<Row>();
  const version = await c.env.DB.prepare('SELECT * FROM mc_versions WHERE deliverable_id = ? AND version = ?').bind(d.id, ap.version).first<Row>();
  return {
    title: `${co!.title} · ${d.platform}`, link: `mc-content/${d.content_id}`, deliverable: d, content: co, version,
    ctx: { budgetCents: 0, sensitive: [...json<string[]>(co!.sensitive, []), ...json<string[]>(co!.campaign_sensitive, [])], jurisdiction: touchesJurisdiction(a, [d.brand_id]), brandIds: [d.brand_id] },
  };
}

mccOps.get('/approvals', async c => {
  const a = await access(c);
  const s = await loadSettings(c.env.DB);
  const which = c.req.query('show') ?? 'pending';
  const { results } = await c.env.DB.prepare(`SELECT ap.*, r.name AS reviewer_name, q.name AS requested_by_name, x.name AS decided_by_name FROM mc_approvals ap LEFT JOIN members r ON r.id = ap.reviewer_id
    LEFT JOIN members q ON q.id = ap.requested_by LEFT JOIN members x ON x.id = ap.decided_by
    ${which === 'pending' ? "WHERE ap.decision = 'Pending'" : ''} ORDER BY ap.decision <> 'Pending', ap.requested_at DESC LIMIT 400`).all<Row>();
  const out = [];
  for (const ap of results) {
    const ctx = await approvalContext(c, a, ap);
    if (!ctx) continue;
    const mayDecide = ap.decision === 'Pending' && canDecide(a, ap, ctx.ctx, s);
    if (which === 'pending' && !mayDecide && ap.requested_by !== a.m.id && !isEditor(a)) continue;
    const ageDays = Math.floor((Date.now() - Date.parse(String(ap.requested_at))) / 86400000);
    out.push({
      ...toApi<Row>(ap), title: ctx.title, link: ctx.link, mayDecide, ageDays, sensitive: ctx.ctx.sensitive, jurisdiction: ctx.ctx.jurisdiction,
      version: ctx.version ? toApi(ctx.version) : null, versionNo: ap.version,
      currentVersion: ctx.deliverable ? ctx.deliverable.version : null,
      campaign: ctx.campaign ? { budgetCents: ctx.campaign.budget_cents, currency: ctx.campaign.currency, objective: ctx.campaign.objective, target: ctx.campaign.target, brands: ctx.campaign.brandIds.map(b => pathOf(a, b)) } : null,
      content: ctx.content ? { coreMessage: ctx.content.core_message, cta: ctx.content.cta, audience: ctx.content.audience } : null,
    });
  }
  return c.json({ approvals: out });
});

mccOps.post('/approvals/:id/decide', async c => {
  const a = await access(c);
  const db = c.env.DB;
  const ap = await db.prepare('SELECT * FROM mc_approvals WHERE id = ?').bind(c.req.param('id')).first<Row>();
  if (!ap) fail(404, 'Approval not found.');
  const ctx = await approvalContext(c, a, ap!);
  if (!ctx) fail(404, 'Approval not found.');
  const v = await body(c, z.object({ decision: z.enum(['Approved', 'Changes requested', 'Rejected']), comment: text(2000) }));
  if (ap!.decision !== 'Pending') fail(409, `This request is already ${String(ap!.decision).toLowerCase()}.`);
  if (!canDecide(a, ap!, ctx!.ctx, await loadSettings(db))) fail(403, ap!.kind === 'Compliance review' ? 'Compliance reviews are decided by the executive or the reviewer she names.' : 'This decision needs the executive (or a delegate she has named).');
  if (v.decision !== 'Approved' && !v.comment) fail(400, 'Say what needs to change, or why it is rejected.');
  const t = nowIso();
  const stmts: Stmt[] = [db.prepare("UPDATE mc_approvals SET decision = ?, decided_by = ?, decided_at = ?, comment = ? WHERE id = ? AND decision = 'Pending'").bind(v.decision, a.m.id, t, v.comment, ap!.id)];
  if (ctx!.campaign) {
    const ca = ctx!.campaign;
    if (ca.stage !== 'Proposed') fail(409, 'This campaign is no longer waiting for approval.');
    if (v.decision === 'Approved') {
      const legal = legalProblems(a, ca.brandIds, ca.practice_area);
      if (legal.length) fail(409, legal.join(' '));
      stmts.push(db.prepare("UPDATE campaigns SET stage = 'Approved', approved_by = ?, approved_at = ?, updated_at = ?, rev = rev + 1 WHERE id = ?").bind(a.m.id, t, t, ca.id));
    } else if (v.decision === 'Changes requested') stmts.push(db.prepare("UPDATE campaigns SET stage = 'Draft', updated_at = ?, rev = rev + 1 WHERE id = ?").bind(t, ca.id));
    else stmts.push(db.prepare("UPDATE campaigns SET stage = 'Cancelled', cancel_reason = ?, closed_at = ?, closed_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ?").bind(`Rejected: ${v.comment}`, t, a.m.id, t, ca.id));
    stmts.push(histStmt(c, 'campaign', ca.id, `${v.decision === 'Approved' ? 'Approved' : v.decision === 'Rejected' ? 'Rejected' : 'Changes requested'} by ${a.m.name}${v.comment ? `: ${v.comment}` : ''}`, { stage: ['Proposed', v.decision === 'Approved' ? 'Approved' : v.decision === 'Rejected' ? 'Cancelled' : 'Draft'] }));
    stmts.push(...notice(c, ca.owner_id, `Campaign ${v.decision.toLowerCase()}`, String(ca.name), v.comment, `campaign/${ca.id}`, `decision:${ap!.id}`));
  } else {
    const d = ctx!.deliverable!;
    if (Number(ap!.version) !== d.version) fail(409, `Version ${ap!.version} has been replaced by version ${d.version}.`);
    let stage = d.stage;
    if (v.decision === 'Approved') {
      if (ap!.kind === 'Final approval') {
        const needsCompliance = ctx!.ctx.sensitive.length > 0;
        const compliance = await db.prepare("SELECT 1 FROM mc_approvals WHERE target_type = 'deliverable' AND target_id = ? AND version = ? AND kind = 'Compliance review' AND decision = 'Approved'").bind(d.id, d.version).first();
        if (needsCompliance && !compliance) fail(409, 'This content is sensitive: its compliance review must be approved before final approval.');
        stage = 'Ready to schedule';
      }
    } else stage = v.decision === 'Rejected' ? 'Cancelled' : 'Changes requested';
    stmts.push(db.prepare(`UPDATE mc_deliverables SET stage = ?${v.decision === 'Rejected' ? ', cancel_reason = ?' : ''}, updated_at = ?, rev = rev + 1 WHERE id = ?`)
      .bind(stage, ...(v.decision === 'Rejected' ? [`Rejected: ${v.comment}`] : []), t, d.id));
    stmts.push(histStmt(c, 'deliverable', d.id, `${ap!.kind} of version ${d.version}: ${v.decision.toLowerCase()} by ${a.m.name}${v.comment ? ` (${v.comment})` : ''}`, { stage: [d.stage, stage] }));
    stmts.push(histStmt(c, 'content', d.content_id, `${(d as Row).platform}: ${ap!.kind} ${v.decision.toLowerCase()}`));
    stmts.push(...notice(c, d.owner_id, v.decision === 'Approved' ? `${ap!.kind} approved` : v.decision === 'Rejected' ? 'Deliverable rejected' : 'Changes requested', ctx!.title, v.comment, ctx!.link, `decision:${ap!.id}`));
  }
  await db.batch(stmts);
  await audit(c, `${ap!.kind}: ${v.decision}`, ctx!.title);
  return c.json({ ok: true });
});

/** The executive can name someone to decide; a manager can route an internal review to a reviewer. */
mccOps.post('/approvals/:id/assign', async c => {
  const a = await access(c);
  const ap = await c.env.DB.prepare('SELECT * FROM mc_approvals WHERE id = ?').bind(c.req.param('id')).first<Row>();
  if (!ap || !(await approvalContext(c, a, ap))) fail(404, 'Approval not found.');
  if (ap!.decision !== 'Pending') fail(409, 'This request is already decided.');
  const v = await body(c, z.object({ reviewerId: z.string() }));
  await checkPerson(c, v.reviewerId, 'reviewer');
  if (a.role !== 'Executive' && !(a.role === 'Manager' && ap!.kind === 'Internal review')) fail(403, 'Only the executive can delegate this decision.');
  const t = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE mc_approvals SET reviewer_id = ?, delegated_by = ? WHERE id = ?').bind(v.reviewerId, a.role === 'Executive' ? a.m.id : null, ap!.id),
    histStmt(c, String(ap!.target_type), String(ap!.target_id), `${ap!.kind} ${a.role === 'Executive' ? 'delegated' : 'assigned'} to a reviewer`),
    ...notice(c, v.reviewerId, `${ap!.kind} for you`, String(ap!.kind), `Assigned by ${a.m.name}`, 'approvals', `approval-assigned:${ap!.id}:${v.reviewerId}:${t}`),
  ]);
  await audit(c, `Delegated ${ap!.kind}`, String(ap!.id));
  return c.json({ ok: true });
});

/* ---------------- Calendar and My Work ---------------- */

mccOps.get('/calendar', async c => {
  const a = await access(c);
  const q = c.req.query();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from ?? '') ? q.from! : addDays(today(), -7), to = /^\d{4}-\d{2}-\d{2}$/.test(q.to ?? '') ? q.to! : addDays(today(), 35);
  const brandSet = q.brand ? new Set(descendantsOf(a, q.brand)) : null;
  const db = c.env.DB;
  const items: Row[] = [];
  const { results: dels } = await db.prepare(`SELECT d.id, d.stage, d.scheduled_at, d.due_date, d.brand_id, d.owner_id, d.channel_id, d.timezone, co.id AS content_id, co.title, co.proposed_date, co.campaign_id,
      ch.platform, ca.name AS campaign_name, o.name AS owner_name FROM mc_deliverables d JOIN mc_content co ON co.id = d.content_id JOIN mc_channels ch ON ch.id = d.channel_id
      LEFT JOIN campaigns ca ON ca.id = co.campaign_id LEFT JOIN members o ON o.id = d.owner_id WHERE d.stage <> 'Cancelled'`).all<Row>();
  for (const d of dels) {
    const date = String(d.scheduled_at || d.due_date || d.proposed_date).slice(0, 10);
    if (!date || date < from || date > to || !a.visible(String(d.brand_id))) continue;
    if (brandSet && !brandSet.has(String(d.brand_id))) continue;
    if (q.channel && d.channel_id !== q.channel) continue;
    if (q.campaign && d.campaign_id !== q.campaign) continue;
    if (q.owner && d.owner_id !== q.owner) continue;
    const kind = ['Scheduled'].includes(String(d.stage)) ? 'Scheduled' : String(d.stage).startsWith('Published') || d.stage === 'Performance reviewed' ? 'Published'
      : d.stage === 'Ready to schedule' ? 'Approved' : 'Planned';
    items.push({ type: 'Deliverable', kind, date, time: d.scheduled_at ? String(d.scheduled_at).slice(11, 16) : '', title: `${d.title} · ${d.platform}`, status: d.stage, owner: d.owner_name,
      brand: pathOf(a, String(d.brand_id)), campaign: d.campaign_name, link: `mc-content/${d.content_id}`, timezone: d.timezone });
  }
  if (!q.channel) {
    for (const ca of await loadCampaigns(c, a)) {
      if (brandSet && !ca.brandIds.some(b => brandSet.has(b))) continue;
      if (q.campaign && ca.id !== q.campaign) continue;
      if (q.owner && ca.owner_id !== q.owner) continue;
      if (['Cancelled', 'Archived'].includes(ca.stage)) continue;
      for (const [k, date] of [['Campaign starts', ca.start_date], ['Campaign ends', ca.end_date]] as const)
        if (date && String(date) >= from && String(date) <= to) items.push({ type: 'Campaign', kind: k, date, time: '', title: String(ca.name), status: ca.stage, brand: ca.brandIds.map(b => pathOf(a, b)).join('; '), link: `campaign/${ca.id}` });
    }
    for (const t of await loadTasks(c, a, "WHERE t.due_date BETWEEN ? AND ? AND t.state <> 'Cancelled'", [from, to])) {
      if (brandSet && !(t.brandId && brandSet.has(String(t.brandId)))) continue;
      if (q.campaign && t.campaignId !== q.campaign) continue;
      if (q.owner && t.assigneeId !== q.owner) continue;
      items.push({ type: 'Task', kind: t.overdue ? 'Overdue task' : 'Task due', date: t.dueDate, time: '', title: String(t.title), status: t.state, owner: t.assigneeName, brand: t.brandPath, campaign: t.campaignName, link: t.campaignId ? `campaign/${t.campaignId}` : 'my-work' });
    }
  }
  items.sort((x, y) => `${x.date}${x.time}`.localeCompare(`${y.date}${y.time}`));
  return c.json({ from, to, items });
});

mccOps.get('/my-work', async c => {
  const a = await access(c);
  const db = c.env.DB;
  const tasks = await loadTasks(c, a, "WHERE (t.assignee_id = ?1 OR (t.reviewer_id = ?1 AND t.state = 'Review') OR (t.blocker_owner_id = ?1 AND t.state = 'Blocked')) AND t.state NOT IN ('Done', 'Cancelled')", [a.m.id]);
  const { results: dels } = await db.prepare(`SELECT d.id, d.stage, d.due_date, d.scheduled_at, d.brand_id, co.id AS content_id, co.title, ch.platform FROM mc_deliverables d JOIN mc_content co ON co.id = d.content_id
    JOIN mc_channels ch ON ch.id = d.channel_id WHERE d.owner_id = ? AND d.stage NOT IN ('Published – verified', 'Performance reviewed', 'Cancelled') ORDER BY d.due_date = '', d.due_date`).bind(a.m.id).all<Row>();
  const { results: notices } = await db.prepare('SELECT * FROM mc_notices WHERE member_id = ? ORDER BY created_at DESC LIMIT 30').bind(a.m.id).all<Row>();
  const s = await loadSettings(db);
  const { results: pend } = await db.prepare("SELECT * FROM mc_approvals WHERE decision = 'Pending'").all<Row>();
  let approvals = 0;
  for (const ap of pend) { const ctx = await approvalContext(c, a, ap); if (ctx && canDecide(a, ap, ctx.ctx, s)) approvals++; }
  return c.json({
    tasks, approvals,
    deliverables: dels.filter(d => a.visible(String(d.brand_id))).map(d => ({ ...toApi<Row>(d), brandPath: pathOf(a, String(d.brand_id)) })),
    notices: notices.map(n => toApi(n)),
    effortHours: tasks.filter(t => t.assigneeId === a.m.id).reduce((n, t) => n + Number(t.effortHours ?? 0), 0),
  });
});

mccOps.post('/notices/read', async c => {
  const a = await access(c);
  await c.env.DB.prepare('UPDATE mc_notices SET read_at = ? WHERE member_id = ? AND read_at IS NULL').bind(nowIso(), a.m.id).run();
  return c.json({ ok: true });
});

/* ---------------- Attention Centre ---------------- */

type Alert = { key: string; kind: string; title: string; detail: string; date: string; link: string; critical?: boolean };
/**
 * Command Centre alerts for one person: overdue and soon-due tasks, blockers due for review, approvals waiting for them,
 * and unread notices. Managers also see overdue critical work at once, other overdue work after a business day, and
 * unassigned work; the executive sees approvals left waiting more than two days.
 */
export async function mccAlerts(c: Context<AppEnv>): Promise<Alert[]> {
  const a = await access(c);
  const db = c.env.DB, d = today(), soon = addDays(d, 2), out: Alert[] = [];
  const mine = await loadTasks(c, a, "WHERE t.state NOT IN ('Done', 'Cancelled') AND (t.assignee_id = ?1 OR t.blocker_owner_id = ?1 OR (t.reviewer_id = ?1 AND t.state = 'Review'))", [a.m.id]);
  for (const t of mine) {
    if (t.assigneeId === a.m.id && t.dueDate && String(t.dueDate) <= soon)
      out.push({ key: `${t.priority === 'Critical' && t.overdue ? 'mc-critical' : 'mc-task'}:${t.id}:${t.dueDate}`, kind: t.overdue ? 'Overdue marketing task' : 'Marketing task due', title: String(t.title), detail: `${t.state}${t.campaignName ? ` · ${t.campaignName}` : ''}`, date: String(t.dueDate), link: 'my-work', critical: t.priority === 'Critical' && t.overdue });
    if (t.state === 'Blocked' && t.blockedReviewDate && String(t.blockedReviewDate) <= d)
      out.push({ key: `mc-blocked:${t.id}:${t.blockedReviewDate}`, kind: 'Blocker to review', title: String(t.title), detail: String(t.blockedReason), date: String(t.blockedReviewDate), link: 'my-work' });
    if (t.state === 'Review' && t.reviewerId === a.m.id)
      out.push({ key: `mc-review:${t.id}:${t.updatedAt}`, kind: 'Task to review', title: String(t.title), detail: `From ${t.assigneeName ?? 'a teammate'}`, date: String(t.updatedAt).slice(0, 10), link: 'my-work' });
  }
  if (isEditor(a)) {
    const all = await loadTasks(c, a, "WHERE t.state NOT IN ('Done', 'Cancelled') AND ((t.due_date <> '' AND t.due_date < ?) OR t.assignee_id IS NULL)", [d]);
    const yesterday = addDays(d, -1);
    for (const t of all) {
      if (t.assigneeId === a.m.id) continue;
      if (!t.assigneeId) { out.push({ key: `mc-unassigned:${t.id}`, kind: 'Unassigned marketing task', title: String(t.title), detail: String(t.campaignName ?? t.brandPath ?? ''), date: String(t.dueDate || String(t.createdAt).slice(0, 10)), link: t.campaignId ? `campaign/${t.campaignId}` : 'my-work' }); continue; }
      if (t.priority === 'Critical' || String(t.dueDate) < yesterday)
        out.push({ key: `${t.priority === 'Critical' ? 'mc-critical' : 'mc-overdue'}:${t.id}:${t.dueDate}`, kind: t.priority === 'Critical' ? 'Critical task overdue' : 'Team task overdue', title: String(t.title), detail: `${t.assigneeName}${t.campaignName ? ` · ${t.campaignName}` : ''}`, date: String(t.dueDate), link: t.campaignId ? `campaign/${t.campaignId}` : 'my-work', critical: t.priority === 'Critical' });
    }
  }
  const s = await loadSettings(db);
  const { results: pend } = await db.prepare("SELECT * FROM mc_approvals WHERE decision = 'Pending'").all<Row>();
  for (const ap of pend) {
    const ctx = await approvalContext(c, a, ap);
    if (!ctx) continue;
    const age = Math.floor((Date.now() - Date.parse(String(ap.requested_at))) / 86400000);
    if (canDecide(a, ap, ctx.ctx, s)) out.push({ key: `mc-approval:${ap.id}`, kind: age >= 1 ? 'Approval waiting' : 'Approval requested', title: `${ap.kind}: ${ctx.title}`, detail: ap.due_date ? `Due ${ap.due_date}` : `Requested ${age ? `${age} day${age === 1 ? '' : 's'} ago` : 'today'}`, date: String(ap.due_date || String(ap.requested_at).slice(0, 10)), link: 'approvals' });
    if (a.role === 'Manager' && age >= 2 && !canDecide(a, ap, ctx.ctx, s))
      out.push({ key: `mc-approval-late:${ap.id}`, kind: 'Approval overdue', title: `${ap.kind}: ${ctx.title}`, detail: `Waiting ${age} days`, date: String(ap.requested_at).slice(0, 10), link: 'approvals' });
  }
  const { results: notes } = await db.prepare('SELECT * FROM mc_notices WHERE member_id = ? AND read_at IS NULL ORDER BY created_at DESC LIMIT 50').bind(a.m.id).all<Row>();
  for (const n of notes) out.push({ key: `mcn:${n.id}`, kind: String(n.kind), title: String(n.title), detail: String(n.detail), date: String(n.created_at).slice(0, 10), link: String(n.link) });
  return out;
}

