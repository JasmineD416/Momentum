import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';
import { parseCsv } from '../../shared/csv';
import { addDays } from '../../shared/time';
import type { AppEnv, Env, Member } from '../env';
import { isAdmin } from '../policy';
import { audit, body, businessDate, dateStr, fail, memberFromRow, newId, nowIso, optDate, rev, text, toApi } from '../util';
import { readXlsx } from '../xlsx';
import { access, checkPerson, diff, histStmt, historyFor, marketingPeople, noSecrets, pathOf, seeBrand, type Access, type Row } from './mcc';
import { kpiOut } from './mcckpi';
import { canEditCampaign, inScope, isEditor, json, loadCampaigns, notice, seeCampaign } from './mccops';
import { buildSnapshot } from './mccreports';

/**
 * Marketing Command Centre, Phase 4: objectives and recorded results, analytics imports, SocialPilot reconciliation, integration
 * incidents and scheduled automations.
 *
 * SocialPilot stays the scheduling and publishing system. Until API access on the firm's plan is confirmed, its post exports are
 * reconciled here: blanks in Momentum are filled, disagreements become conflicts for a person to settle, and nothing is overwritten.
 * No API tokens or passwords are stored.
 */
export const mccInt = new Hono<AppEnv>();

const today = () => businessDate();
const needEditor = (a: Access) => { if (!isEditor(a)) fail(403, 'Only marketing managers and the executive can do this.'); };
const needExec = (a: Access, what: string) => { if (a.role !== 'Executive') fail(403, `Only the marketing executive can ${what}.`); };
const canRunAutomations = (a: Access) => a.role === 'Executive' || isAdmin(a.m);
type Stmt = ReturnType<D1Database['prepare']>;

/* ---------------- Who sees what ---------------- */

type Entity = { type: 'brand' | 'campaign' | 'channel' | 'deliverable'; id: string; label: string; link: string; brandIds: string[]; ownerId?: string | null };

async function seeEntity(c: Context<AppEnv>, a: Access, type: string, id: string): Promise<Entity> {
  const db = c.env.DB;
  if (type === 'brand') { const b = seeBrand(a, id); return { type, id, label: pathOf(a, b.id), link: `mc-brand/${b.id}`, brandIds: [b.id], ownerId: b.owner_id as string | null }; }
  if (type === 'campaign') { const ca = await seeCampaign(c, a, id); return { type, id, label: String(ca.name), link: `campaign/${ca.id}`, brandIds: ca.brandIds, ownerId: ca.owner_id as string | null }; }
  if (type === 'deliverable') {
    const d = await db.prepare(`SELECT d.id, d.brand_id, d.owner_id, d.content_id, co.title, ch.platform FROM mc_deliverables d JOIN mc_content co ON co.id = d.content_id JOIN mc_channels ch ON ch.id = d.channel_id WHERE d.id = ?`).bind(id).first<Row>();
    if (!d || !a.visible(String(d.brand_id))) fail(404, 'Deliverable not found.');
    return { type, id, label: `${d!.title} · ${d!.platform} · ${pathOf(a, String(d!.brand_id))}`, link: `mc-content/${d!.content_id}`, brandIds: [String(d!.brand_id)], ownerId: d!.owner_id as string | null };
  }
  if (type === 'channel') {
    const ch = await db.prepare('SELECT id, platform, account_name, handle, url, owner_id FROM mc_channels WHERE id = ?').bind(id).first<Row>();
    const { results: links } = await db.prepare('SELECT brand_id FROM mc_brand_channels WHERE channel_id = ?').bind(id).all<Row>();
    const brandIds = links.map(l => String(l.brand_id));
    if (!ch || (brandIds.length && !brandIds.some(b => a.visible(b)))) fail(404, 'Channel not found.');
    return { type, id, label: `${ch!.platform} ${ch!.account_name || ch!.handle || ch!.url}`, link: `mc-channel/${id}`, brandIds, ownerId: ch!.owner_id as string | null };
  }
  return fail(400, 'Unknown record type.');
}

/** Resolve many entities at once for lists; anything not visible to this person is left out. */
async function labels(c: Context<AppEnv>, a: Access, rows: { entity_type: unknown; entity_id: unknown }[]) {
  const out = new Map<string, Entity>();
  for (const r of rows) {
    const k = `${r.entity_type}:${r.entity_id}`;
    if (out.has(k)) continue;
    try { out.set(k, await seeEntity(c, a, String(r.entity_type), String(r.entity_id))); } catch { /* not visible */ }
  }
  return out;
}

/** May this person record results for this record? Editors anywhere; contributors for their own brands, campaigns and posts. */
async function canRecord(c: Context<AppEnv>, a: Access, e: Entity) {
  if (isEditor(a)) return true;
  if (a.role !== 'Contributor') return false;
  if (e.ownerId === a.m.id || inScope(a, e.brandIds)) return true;
  if (e.type === 'campaign') return canEditCampaign(a, await seeCampaign(c, a, e.id));
  return false;
}

/* ---------------- Objectives ---------------- */

const objectiveIn = z.object({
  entityType: z.enum(['brand', 'campaign']), entityId: z.string().min(1),
  metric: z.string().trim().min(1, 'is required').max(120), definition: text(1000), unit: text(40),
  baseline: z.number().finite().nullable().default(null), baselineDate: optDate, target: z.number().finite().nullable().default(null),
  rollup: z.enum(['Latest', 'Sum']).default('Latest'), periodStart: dateStr, periodEnd: dateStr,
  ownerId: z.string().nullable().default(null), source: text(200), notes: text(2000),
});
const objectiveCols = ['metric', 'definition', 'unit', 'baseline', 'baseline_date', 'target', 'rollup', 'period_start', 'period_end', 'owner_id', 'source', 'notes'];
const objectiveRow = (v: z.infer<typeof objectiveIn>): Row => ({
  metric: v.metric, definition: v.definition, unit: v.unit, baseline: v.baseline, baseline_date: v.baselineDate, target: v.target, rollup: v.rollup,
  period_start: v.periodStart, period_end: v.periodEnd, owner_id: v.ownerId, source: v.source, notes: v.notes,
});
/** Changing any of these means the executive has to approve the target again. */
const targetCols = ['metric', 'definition', 'unit', 'baseline', 'target', 'rollup', 'period_start', 'period_end'];

async function checkObjective(c: Context<AppEnv>, a: Access, v: z.infer<typeof objectiveIn>) {
  if (v.periodEnd < v.periodStart) fail(400, 'The period ends before it starts.');
  if (v.baseline != null && !v.baselineDate) fail(400, 'Give the date the baseline was measured, or leave the baseline blank.');
  await checkPerson(c, v.ownerId, 'owner');
  noSecrets([v.metric, v.definition, v.source, v.notes]);
  return seeEntity(c, a, v.entityType, v.entityId);
}

async function loadObjective(c: Context<AppEnv>, a: Access, id: string) {
  const o = await c.env.DB.prepare(`SELECT o.*, m.name AS owner_name, s.name AS submitted_by_name, d.name AS decided_by_name FROM mc_objectives o
    LEFT JOIN members m ON m.id = o.owner_id LEFT JOIN members s ON s.id = o.submitted_by LEFT JOIN members d ON d.id = o.decided_by WHERE o.id = ?`).bind(id).first<Row & { rev: number; status: string }>();
  if (!o) fail(404, 'Objective not found.');
  const e = await seeEntity(c, a, String(o!.entity_type), String(o!.entity_id));
  return { o: o!, e };
}
const objectiveOut = async (db: D1Database, o: Row, e: Entity) => ({ ...toApi<Row>(o), entity: { type: e.type, id: e.id, label: e.label, link: e.link }, kpi: await kpiOut(db, o) });

mccInt.get('/objectives', async c => {
  const a = await access(c);
  const type = c.req.query('type'), id = c.req.query('id'), db = c.env.DB;
  const where = type && id ? 'WHERE o.entity_type = ? AND o.entity_id = ?' : '';
  const { results } = await db.prepare(`SELECT o.*, m.name AS owner_name FROM mc_objectives o LEFT JOIN members m ON m.id = o.owner_id ${where}
    ORDER BY o.status = 'Retired', o.period_end DESC, o.metric`).bind(...(where ? [type, id] : [])).all<Row>();
  const seen = await labels(c, a, results as { entity_type: unknown; entity_id: unknown }[]);
  const out = [];
  for (const o of results) { const e = seen.get(`${o.entity_type}:${o.entity_id}`); if (e) out.push(await objectiveOut(db, o, e)); }
  return c.json({ objectives: out, canEdit: isEditor(a), isExecutive: a.role === 'Executive' });
});

mccInt.get('/objectives/:id', async c => {
  const a = await access(c);
  const { o, e } = await loadObjective(c, a, c.req.param('id'));
  return c.json({ objective: await objectiveOut(c.env.DB, o, e), history: await historyFor(c, 'objective', String(o.id)), canEdit: isEditor(a), isExecutive: a.role === 'Executive' });
});

mccInt.post('/objectives', async c => {
  const a = await access(c);
  needEditor(a);
  const v = await body(c, objectiveIn);
  const e = await checkObjective(c, a, v);
  const id = newId(), t = nowIso(), r = objectiveRow(v);
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO mc_objectives (id, entity_type, entity_id, ${objectiveCols.join(', ')}, created_by, created_at, updated_by, updated_at)
      VALUES (?, ?, ?, ${objectiveCols.map(() => '?').join(', ')}, ?, ?, ?, ?)`).bind(id, v.entityType, v.entityId, ...objectiveCols.map(k => r[k]), a.m.id, t, a.m.id, t),
    histStmt(c, 'objective', id, `Objective added for ${e.label}`),
  ]);
  return c.json({ id }, 201);
});

mccInt.put('/objectives/:id', async c => {
  const a = await access(c);
  needEditor(a);
  const { o } = await loadObjective(c, a, c.req.param('id'));
  const v = await body(c, objectiveIn.extend({ rev }));
  if (o.status === 'Retired') fail(409, 'This objective is retired.');
  if (o.rev !== v.rev) fail(409, 'This objective was changed by someone else since you opened it. Refresh and try again.');
  if (v.entityType !== o.entity_type || v.entityId !== o.entity_id) fail(400, 'An objective can’t be moved to another record; retire it and add a new one.');
  await checkObjective(c, a, v);
  const after = objectiveRow(v), changes = diff(o, after, objectiveCols);
  if (!Object.keys(changes).length) return c.json({ ok: true, rev: o.rev });
  // An approved or proposed target that changes goes back to draft; its history keeps the approved values.
  const reopen = ['Approved', 'Proposed'].includes(o.status) && targetCols.some(k => k in changes);
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE mc_objectives SET ${objectiveCols.map(k => `${k} = ?`).join(', ')}, status = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
      .bind(...objectiveCols.map(k => after[k]), reopen ? 'Draft' : o.status, a.m.id, nowIso(), o.id, v.rev),
    histStmt(c, 'objective', String(o.id), reopen ? `Edited; was ${String(o.status).toLowerCase()}, so it needs approval again` : 'Edited', changes),
  ]);
  return c.json({ ok: true, rev: v.rev + 1, reopened: reopen });
});

mccInt.post('/objectives/:id/:action', async c => {
  const a = await access(c);
  const { o, e } = await loadObjective(c, a, c.req.param('id'));
  const action = c.req.param('action'), db = c.env.DB, t = nowIso();
  if (action === 'submit') {
    needEditor(a);
    if (!['Draft', 'Returned'].includes(o.status)) fail(409, `This objective is ${o.status.toLowerCase()}.`);
    const missing = [o.target == null && 'a target', !o.source && 'the data source', !o.owner_id && 'an owner', !o.definition && 'what counts (definition)'].filter(Boolean);
    if (missing.length) fail(400, `Before submitting, add ${missing.join(', ')}.`);
    const execs = (await marketingPeople(c)).filter(p => p.role === 'Owner').map(p => p.id);
    await db.batch([
      db.prepare("UPDATE mc_objectives SET status = 'Proposed', submitted_by = ?, submitted_at = ?, rev = rev + 1 WHERE id = ?").bind(a.m.id, t, o.id),
      histStmt(c, 'objective', String(o.id), 'Submitted for approval'),
      ...execs.flatMap(id => notice(c, id, 'Target to approve', `${o.metric}: ${e.label}`, `Target ${o.target}${o.unit ? ` ${o.unit}` : ''}`, 'mc-analytics', `objective-submitted:${o.id}:${t}`)),
    ]);
  } else if (action === 'decide') {
    needExec(a, 'approve targets');
    if (o.status !== 'Proposed') fail(409, 'This objective isn’t waiting for a decision.');
    const v = await body(c, z.object({ decision: z.enum(['Approved', 'Returned']), comment: text(1000) }));
    if (v.decision === 'Returned' && !v.comment) fail(400, 'Say what needs to change.');
    await db.batch([
      db.prepare('UPDATE mc_objectives SET status = ?, decided_by = ?, decided_at = ?, decision_comment = ?, rev = rev + 1 WHERE id = ?').bind(v.decision, a.m.id, t, v.comment, o.id),
      histStmt(c, 'objective', String(o.id), `${v.decision}${v.comment ? `: ${v.comment}` : ''}`),
      ...notice(c, o.submitted_by, `Target ${v.decision.toLowerCase()}`, `${o.metric}: ${e.label}`, v.comment, 'mc-analytics', `objective-decided:${o.id}:${t}`),
    ]);
    await audit(c, `${v.decision} marketing target`, `${o.metric}: ${e.label}`);
  } else if (action === 'retire') {
    needEditor(a);
    if (o.status === 'Retired') fail(409, 'Already retired.');
    const v = await body(c, z.object({ reason: z.string().trim().min(1, 'Say why').max(500) }));
    await db.batch([
      db.prepare("UPDATE mc_objectives SET status = 'Retired', rev = rev + 1, updated_by = ?, updated_at = ? WHERE id = ?").bind(a.m.id, t, o.id),
      histStmt(c, 'objective', String(o.id), `Retired: ${v.reason}`),
    ]);
  } else fail(404, 'Unknown action.');
  return c.json({ ok: true });
});

/* ---------------- Recorded results ---------------- */

const metricIn = z.object({
  entityType: z.enum(['brand', 'campaign', 'channel', 'deliverable']), entityId: z.string().min(1),
  metric: z.string().trim().min(1, 'is required').max(120), value: z.number().finite(), unit: text(40),
  periodStart: dateStr, periodEnd: dateStr, source: z.string().trim().min(1, 'is required').max(200), observedAt: optDate, note: text(500),
});

mccInt.get('/metrics', async c => {
  const a = await access(c);
  const type = c.req.query('type'), id = c.req.query('id');
  const where = type && id ? 'WHERE x.entity_type = ? AND x.entity_id = ?' : '';
  const { results } = await c.env.DB.prepare(`SELECT x.*, m.name AS created_by_name, i.file_name FROM mc_metrics x LEFT JOIN members m ON m.id = x.created_by LEFT JOIN mc_imports i ON i.id = x.import_id
    ${where} ORDER BY x.period_end DESC, x.metric LIMIT 1000`).bind(...(where ? [type, id] : [])).all<Row>();
  const seen = await labels(c, a, results as { entity_type: unknown; entity_id: unknown }[]);
  return c.json({
    metrics: results.flatMap(r => { const e = seen.get(`${r.entity_type}:${r.entity_id}`); return e ? [{ ...toApi<Row>(r), entity: { type: e.type, id: e.id, label: e.label, link: e.link } }] : []; }),
    canEdit: isEditor(a),
  });
});

mccInt.post('/metrics', async c => {
  const a = await access(c);
  const v = await body(c, metricIn);
  const e = await seeEntity(c, a, v.entityType, v.entityId);
  if (!(await canRecord(c, a, e))) fail(403, 'You can record results only for your brands, campaigns and posts.');
  if (v.periodEnd < v.periodStart) fail(400, 'The period ends before it starts.');
  const observed = v.observedAt || today();
  if (observed > today()) fail(400, 'The date the figure was read can’t be in the future.');
  if (v.periodStart > today()) fail(400, 'Results can’t be recorded for a period that hasn’t started.');
  noSecrets([v.metric, v.source, v.note]);
  const db = c.env.DB;
  const dup = await db.prepare('SELECT value FROM mc_metrics WHERE entity_type = ? AND entity_id = ? AND metric = ? AND period_start = ? AND period_end = ? AND source = ?')
    .bind(v.entityType, v.entityId, v.metric, v.periodStart, v.periodEnd, v.source).first<Row>();
  if (dup) fail(409, `This result is already recorded (${dup.value}) for that period and source. Remove it first if it was wrong.`);
  const id = newId();
  await db.batch([
    db.prepare(`INSERT INTO mc_metrics (id, entity_type, entity_id, metric, value, unit, period_start, period_end, source, observed_at, note, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, v.entityType, v.entityId, v.metric, v.value, v.unit, v.periodStart, v.periodEnd, v.source, observed, v.note, a.m.id, nowIso()),
    histStmt(c, 'metric', id, `Recorded ${v.metric} = ${v.value}${v.unit ? ` ${v.unit}` : ''} for ${e.label} (${v.periodStart} to ${v.periodEnd}, ${v.source})`),
  ]);
  return c.json({ id }, 201);
});

mccInt.delete('/metrics/:id', async c => {
  const a = await access(c);
  needEditor(a);
  const db = c.env.DB;
  const m = await db.prepare('SELECT * FROM mc_metrics WHERE id = ?').bind(c.req.param('id')).first<Row>();
  if (!m) fail(404, 'Result not found.');
  const e = await seeEntity(c, a, String(m!.entity_type), String(m!.entity_id));
  await db.batch([
    db.prepare('DELETE FROM mc_metrics WHERE id = ?').bind(m!.id),
    histStmt(c, 'metric', String(m!.id), `Removed ${m!.metric} = ${m!.value} for ${e.label} (${m!.period_start} to ${m!.period_end}, ${m!.source})`),
  ]);
  await audit(c, 'Removed a marketing result', `${m!.metric}: ${e.label}`);
  return c.json({ ok: true });
});

/* ---------------- Imports: analytics results and SocialPilot post exports ---------------- */

/**
 * Both imports work the same way: upload, choose which column holds what (Momentum suggests, a person confirms), check the file
 * (nothing is saved; duplicates, errors and conflicts are listed), then import. Every import can be undone.
 */
const IMPORT_FIELDS = {
  metrics: {
    brand: { l: 'Brand', words: ['brand', 'brandpath', 'market'] },
    campaign: { l: 'Campaign', words: ['campaign', 'campaignname'] },
    metric: { l: 'Measure', words: ['metric', 'measure', 'kpi', 'name'], fixed: true },
    value: { l: 'Value', words: ['value', 'count', 'total', 'amount', 'result'], req: true },
    unit: { l: 'Unit', words: ['unit', 'units'], fixed: true },
    periodStart: { l: 'Period start', words: ['periodstart', 'from', 'start', 'startdate'], fixed: true },
    periodEnd: { l: 'Period end (or date)', words: ['periodend', 'to', 'end', 'enddate', 'date', 'day'], fixed: true, req: true },
    source: { l: 'Source', words: ['source', 'datasource', 'system'], fixed: true, req: true },
    observedAt: { l: 'Read on', words: ['observedat', 'observed', 'readon', 'measuredon', 'exported'], fixed: true },
    note: { l: 'Note', words: ['note', 'notes', 'comment'] },
  },
  socialpilot: {
    postId: { l: 'Post ID', words: ['postid', 'id', 'socialpilotid', 'externalid'], req: true },
    momentumId: { l: 'Momentum deliverable ID', words: ['momentumid', 'deliverableid', 'momentum'] },
    account: { l: 'Account', words: ['account', 'accountname', 'profile', 'channel', 'handle'] },
    scheduledAt: { l: 'Scheduled time', words: ['scheduledat', 'scheduled', 'scheduledtime', 'scheduledon', 'scheduledate', 'publishtime', 'time'] },
    status: { l: 'Status', words: ['status', 'state', 'poststatus'] },
    url: { l: 'Post link', words: ['url', 'link', 'postlink', 'posturl', 'permalink', 'publishedurl'] },
  },
} as const;
type Kind = keyof typeof IMPORT_FIELDS;
type FieldDef = { l: string; words: readonly string[]; req?: boolean; fixed?: boolean };
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const mappingIn = z.object({ cols: z.record(z.string(), z.string()).default({}), fixed: z.record(z.string(), z.string().max(200)).default({}) });
type Mapping = z.infer<typeof mappingIn>;

function readSheet(bytes: Uint8Array, fileName: string): string[][] {
  let rows: string[][];
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    let book: Map<string, string[][]>;
    try { book = readXlsx(bytes); } catch { return fail(400, 'That file couldn’t be read as an Excel workbook (.xlsx).'); }
    rows = [...book.values()].find(r => r.some(x => x.some(v => String(v ?? '').trim()))) ?? [];
  } else {
    if (/\.xls$/i.test(fileName)) fail(400, 'Save the spreadsheet as .xlsx or .csv first (older .xls files can’t be read).');
    rows = parseCsv(new TextDecoder().decode(bytes).replace(/^﻿/, ''));
  }
  const hi = rows.findIndex(r => r.filter(v => String(v ?? '').trim()).length >= 2);
  if (hi < 0) fail(400, 'The file needs a header row naming its columns.');
  return rows.slice(hi).map(r => r.map(v => String(v ?? '').trim()));
}

function suggest(kind: Kind, headers: string[]): Mapping {
  const cols: Record<string, string> = {};
  for (const [f, d] of Object.entries(IMPORT_FIELDS[kind]) as [string, FieldDef][]) {
    const h = headers.find(x => d.words.includes(key(x)) && !Object.values(cols).includes(x));
    if (h) cols[f] = h;
  }
  return { cols, fixed: {} };
}

const NUM = /^-?\d+(\.\d+)?$/;
const toNumber = (s: string) => { const t = s.replace(/[,\s$€£%]/g, '').replace(/^\((.*)\)$/, '-$1'); return NUM.test(t) ? Number(t) : null; };
/** Dates as YYYY-MM-DD; also accepts "2026-11-03 14:00", "11/03/2026" (month first, as SocialPilot exports) and Excel serial days. */
function toDate(s: string): string | null {
  const t = s.trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  if (/^\d{5}(\.\d+)?$/.test(t)) return new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(t)) * 86400000).toISOString().slice(0, 10);
  return null;
}
function toDateTime(s: string): string | null {
  const d = toDate(s);
  if (!d) return null;
  const tm = s.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]\.?m\.?)?/i);
  if (!tm) return d;
  let h = Number(tm[1]);
  if (tm[3]) { const pm = /^p/i.test(tm[3]); if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
  return `${d}T${String(h).padStart(2, '0')}:${tm[2]}`;
}
const normUrl = (u: string) => u.trim().toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/+$/, '');

type Line = { line: number; message: string };
type Plan = {
  rows: number; errors: Line[]; duplicates: Line[]; conflicts: (Line & { entityType: string; entityId: string; field: string; momentum: string; external: string; ref: string; label: string })[];
  notes: Line[]; preview: Line[]; ignoredColumns: string[];
  inserts: { line: number; stmt: (importId: string) => Stmt }[]; fills: { line: number; deliverableId: string; contentId: string; field: string; value: string }[];
  incidents: { postId: string; title: string; detail: string; link: string; ownerId: string | null }[];
};
const emptyPlan = (rows: number, ignored: string[]): Plan => ({ rows, errors: [], duplicates: [], conflicts: [], notes: [], preview: [], ignoredColumns: ignored, inserts: [], fills: [], incidents: [] });

function checkMapping(kind: Kind, headers: string[], map: Mapping) {
  const defs = IMPORT_FIELDS[kind] as Record<string, FieldDef>;
  for (const [f, h] of Object.entries(map.cols)) {
    if (!defs[f]) fail(400, `Unknown field “${f}”.`);
    if (h && !headers.includes(h)) fail(400, `The file has no column called “${h}”.`);
  }
  for (const f of Object.keys(map.fixed)) if (!defs[f]?.fixed) fail(400, `“${defs[f]?.l ?? f}” can’t be set for the whole file.`);
  for (const [f, d] of Object.entries(defs)) if (d.req && !map.cols[f] && !map.fixed[f]?.trim()) fail(400, `Choose the column for ${d.l}.`);
  if (kind === 'metrics') {
    if (!map.cols.brand && !map.cols.campaign) fail(400, 'Choose the Brand column, the Campaign column, or both.');
    if (!map.cols.metric && !map.fixed.metric?.trim()) fail(400, 'Choose the column for Measure, or type the measure for the whole file.');
  }
  // Columns that look like passwords or tokens are never read.
  const used = new Set(Object.values(map.cols));
  for (const h of used) if (/password|passcode|pwd|secret|token/i.test(h)) fail(400, `“${h}” looks like a password column. Momentum never stores passwords; leave it unmapped.`);
  return headers.filter(h => h && !used.has(h));
}

async function planMetrics(c: Context<AppEnv>, a: Access, table: string[][], map: Mapping, fileName: string): Promise<Plan> {
  const [head, ...rows] = table;
  const plan = emptyPlan(0, checkMapping('metrics', head, map));
  const col = (f: string) => (map.cols[f] ? head.indexOf(map.cols[f]) : -1);
  const get = (r: string[], f: string) => { const i = col(f); return (i >= 0 ? r[i] ?? '' : map.fixed[f] ?? '').trim(); };
  const campaigns = (await loadCampaigns(c, a)).filter(ca => ca.stage !== 'Archived');
  const visible = a.brands.filter(b => a.visible(b.id));
  const db = c.env.DB, d = today(), seen = new Map<string, number>();
  const { results: existing } = await db.prepare('SELECT id, entity_type, entity_id, metric, period_start, period_end, source, value FROM mc_metrics').all<Row>();
  const exKey = (t: unknown, id: unknown, m: unknown, ps: unknown, pe: unknown, s: unknown) => [t, id, String(m).toLowerCase(), ps, pe, String(s).toLowerCase()].join('|');
  const exMap = new Map(existing.map(x => [exKey(x.entity_type, x.entity_id, x.metric, x.period_start, x.period_end, x.source), x]));
  rows.forEach((r, i) => {
    if (!r.some(Boolean)) return;
    plan.rows++;
    const line = i + 2, errs: string[] = [];
    let type: 'brand' | 'campaign' = 'brand', id = '', label = '';
    const camp = get(r, 'campaign'), brandRef = get(r, 'brand');
    if (camp) {
      const hits = campaigns.filter(ca => String(ca.name).toLowerCase() === camp.toLowerCase());
      if (hits.length === 1) { type = 'campaign'; id = hits[0].id; label = String(hits[0].name); }
      else errs.push(hits.length ? `Campaign “${camp}” matches more than one campaign.` : `Campaign “${camp}” isn’t in Momentum (or isn’t visible to you).`);
    } else if (brandRef) {
      const parts = brandRef.split(/\s*(?:>|›|\/)\s*/).map(s => s.toLowerCase()).filter(Boolean);
      const hits = visible.filter(b => { const p = pathOf(a, b.id).toLowerCase().split(' › '); return p.length >= parts.length && parts.every((s, j) => p[p.length - parts.length + j] === s); });
      if (hits.length === 1) { id = hits[0].id; label = pathOf(a, id); }
      else errs.push(hits.length ? `“${brandRef}” matches more than one brand; write it as Parent > Child.` : `Brand “${brandRef}” isn’t in the directory (or isn’t visible to you).`);
    } else errs.push('No brand or campaign.');
    const metric = get(r, 'metric'), source = get(r, 'source'), unit = get(r, 'unit'), note = get(r, 'note');
    if (!metric) errs.push('No measure.');
    if (!source) errs.push('No source.');
    const raw = get(r, 'value'), value = raw ? toNumber(raw) : null;
    if (!raw) errs.push('No value. (Missing results are left out, never recorded as zero.)');
    else if (value == null) errs.push(`Value “${raw}” isn’t a number.`);
    const pe = toDate(get(r, 'periodEnd')), psRaw = get(r, 'periodStart'), ps = psRaw ? toDate(psRaw) : pe;
    if (!pe) errs.push(`Date “${get(r, 'periodEnd')}” isn’t a date (YYYY-MM-DD).`);
    if (psRaw && !ps) errs.push(`Period start “${psRaw}” isn’t a date.`);
    if (pe && ps && ps > pe) errs.push('The period ends before it starts.');
    if (ps && ps > d) errs.push('That period hasn’t started yet.');
    const obsRaw = get(r, 'observedAt'), observed = obsRaw ? toDate(obsRaw) : d;
    if (obsRaw && !observed) errs.push(`“Read on” date “${obsRaw}” isn’t a date.`);
    if (observed && observed > d) errs.push('The “read on” date is in the future.');
    if ([metric, source, note].some(v => /password|passcode|api[_ -]?key|secret|token/i.test(v))) errs.push('Looks like it contains a password or key.');
    if (errs.length) { plan.errors.push({ line, message: errs.join(' ') }); return; }
    const k = exKey(type, id, metric, ps, pe, source);
    if (seen.has(k)) { plan.duplicates.push({ line, message: `Same result as line ${seen.get(k)} of this file.` }); return; }
    seen.set(k, line);
    const old = exMap.get(k);
    if (old) {
      if (Number(old.value) === value) plan.duplicates.push({ line, message: `Already recorded: ${metric} = ${value} for ${label}.` });
      else plan.conflicts.push({ line, message: `${label}: ${metric} ${ps} to ${pe} is recorded as ${old.value}; the file says ${value}.`, entityType: 'metric', entityId: String(old.id), field: 'value', momentum: String(old.value), external: String(value), ref: `${fileName} line ${line}`, label: `${metric} · ${label}` });
      return;
    }
    plan.preview.push({ line, message: `${label}: ${metric} = ${value}${unit ? ` ${unit}` : ''} (${ps === pe ? pe : `${ps} to ${pe}`}, ${source})` });
    plan.inserts.push({ line, stmt: importId => db.prepare(`INSERT INTO mc_metrics (id, entity_type, entity_id, metric, value, unit, period_start, period_end, source, observed_at, note, import_id, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(newId(), type, id, metric, value, unit, ps, pe, source, observed, note, importId, a.m.id, nowIso()) });
  });
  return plan;
}

const FAILED = /fail|error|reject|expired|disconnect/i, PUBLISHED = /publish|posted|sent|live|success/i;

async function planSocialPilot(c: Context<AppEnv>, a: Access, table: string[][], map: Mapping, fileName: string): Promise<Plan> {
  const [head, ...rows] = table;
  const plan = emptyPlan(0, checkMapping('socialpilot', head, map));
  const col = (f: string) => (map.cols[f] ? head.indexOf(map.cols[f]) : -1);
  const get = (r: string[], f: string) => { const i = col(f); return i >= 0 ? (r[i] ?? '').trim() : ''; };
  const db = c.env.DB;
  const { results: ds } = await db.prepare(`SELECT d.id, d.content_id, d.brand_id, d.owner_id, d.stage, d.scheduled_at, d.external_id, d.published_url, co.title, ch.platform
    FROM mc_deliverables d JOIN mc_content co ON co.id = d.content_id JOIN mc_channels ch ON ch.id = d.channel_id`).all<Row>();
  const mine = ds.filter(x => a.visible(String(x.brand_id)));
  const byExt = new Map<string, Row[]>();
  for (const x of ds) if (x.external_id) byExt.set(String(x.external_id), [...(byExt.get(String(x.external_id)) ?? []), x]);
  const seen = new Map<string, number>(), claimed = new Map<string, string>();
  rows.forEach((r, i) => {
    if (!r.some(Boolean)) return;
    plan.rows++;
    const line = i + 2, postId = get(r, 'postId');
    if (!postId) { plan.errors.push({ line, message: 'No post ID.' }); return; }
    if (seen.has(postId)) { plan.duplicates.push({ line, message: `Post ${postId} is also on line ${seen.get(postId)}.` }); return; }
    seen.set(postId, line);
    const label = (x: Row) => `${x.title} · ${x.platform} · ${pathOf(a, String(x.brand_id))}`;
    // Match: the post ID already recorded on a deliverable; else the Momentum ID column; else the public link.
    let d: Row | undefined;
    const holders = byExt.get(postId) ?? [];
    if (holders.length > 1) { plan.errors.push({ line, message: `Post ${postId} is recorded on ${holders.length} deliverables; fix that in Momentum first.` }); return; }
    if (holders.length) {
      d = mine.find(x => x.id === holders[0].id);
      if (!d) { plan.errors.push({ line, message: `Post ${postId} belongs to a deliverable you can’t see.` }); return; }
    }
    const mid = get(r, 'momentumId'), url = get(r, 'url');
    if (!d && mid) {
      d = mine.find(x => x.id === mid);
      if (!d) { plan.errors.push({ line, message: `Momentum ID “${mid}” isn’t a deliverable you can see.` }); return; }
    }
    if (!d && url) d = mine.find(x => x.published_url && normUrl(String(x.published_url)) === normUrl(url));
    if (!d) { plan.notes.push({ line, message: `Post ${postId}${get(r, 'account') ? ` (${get(r, 'account')})` : ''} isn’t linked to anything in Momentum. Add its Momentum ID or link to match it; nothing is created from it.` }); return; }
    if (claimed.has(String(d.id))) { plan.errors.push({ line, message: `${label(d)} is already matched to post ${claimed.get(String(d.id))} in this file.` }); return; }
    claimed.set(String(d.id), postId);
    const changes: string[] = [];
    const compare = (field: string, ours: string, theirs: string, same: (x: string, y: string) => boolean, show: string) => {
      if (!theirs) return;
      if (!ours) { plan.fills.push({ line, deliverableId: String(d!.id), contentId: String(d!.content_id), field, value: theirs }); changes.push(`${show} ${theirs}`); return; }
      if (!same(ours, theirs)) plan.conflicts.push({ line, message: `${label(d!)}: ${show} is ${ours} in Momentum and ${theirs} in SocialPilot.`, entityType: 'deliverable', entityId: String(d!.id), field, momentum: ours, external: theirs, ref: postId, label: label(d!) });
    };
    compare('external_id', String(d.external_id ?? ''), postId, (x, y) => x === y, 'post ID');
    const schedRaw = get(r, 'scheduledAt'), sched = schedRaw ? toDateTime(schedRaw) : null;
    if (schedRaw && !sched) plan.notes.push({ line, message: `Scheduled time “${schedRaw}” wasn’t understood; left out.` });
    compare('scheduled_at', String(d.scheduled_at ?? ''), sched ?? '', (x, y) => x.slice(0, 16) === y.slice(0, 16), 'scheduled time');
    if (url && !/^https:\/\//i.test(url)) plan.notes.push({ line, message: `Post link “${url}” isn’t an https link; left out.` });
    else compare('published_url', String(d.published_url ?? ''), url, (x, y) => normUrl(x) === normUrl(y), 'public link');
    const status = get(r, 'status');
    if (status && FAILED.test(status)) {
      plan.incidents.push({ postId, title: `SocialPilot reports a failed post: ${label(d)}`, detail: `Post ${postId} status “${status}” (${fileName || 'SocialPilot export'})`, link: `mc-content/${d.content_id}`, ownerId: (d.owner_id as string) ?? null });
      changes.push(`failed in SocialPilot (“${status}”): an incident will be opened`);
    } else if (status && PUBLISHED.test(status) && !['Published – verified', 'Performance reviewed'].includes(String(d.stage))) {
      plan.notes.push({ line, message: `${label(d)} is published in SocialPilot. Check the public post and record the verification in Momentum.` });
    }
    plan.preview.push({ line, message: `${label(d)}: ${changes.length ? changes.join('; ') : 'already matches'}` });
  });
  return plan;
}

const planOut = (p: Plan) => ({
  rows: p.rows, toImport: p.inserts.length + new Set(p.fills.map(f => f.deliverableId)).size, fills: p.fills.length, incidents: p.incidents.length,
  errors: p.errors, duplicates: p.duplicates, conflicts: p.conflicts.map(x => ({ line: x.line, message: x.message })), notes: p.notes, preview: p.preview.slice(0, 300), ignoredColumns: p.ignoredColumns,
});

mccInt.post('/imports/:kind', async c => {
  const a = await access(c);
  needEditor(a);
  const kind = c.req.param('kind') as Kind;
  if (!(kind in IMPORT_FIELDS)) fail(404, 'Unknown import.');
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) fail(400, 'Choose the file to import.');
  if (bytes.length > 5_000_000) fail(413, 'That file is too large (5 MB at most).');
  const fileName = (c.req.query('name') ?? '').slice(0, 200), commit = c.req.query('commit') === '1';
  const table = readSheet(bytes, fileName);
  const headers = table[0];
  const fields = Object.entries(IMPORT_FIELDS[kind] as Record<string, FieldDef>).map(([k, d]) => ({ k, l: d.l, req: !!d.req, fixed: !!d.fixed }));
  const rawMap = c.req.query('mapping');
  // First upload: no mapping yet. Suggest one; a person confirms it before anything is checked or saved.
  if (!rawMap) return c.json({ needsMapping: true, headers: headers.filter(Boolean), suggested: suggest(kind, headers), fields, rows: table.length - 1 });
  let map: Mapping;
  try { map = mappingIn.parse(JSON.parse(rawMap)); } catch { return fail(400, 'The column choices couldn’t be read.'); }
  map = { cols: Object.fromEntries(Object.entries(map.cols).filter(([, h]) => h)), fixed: Object.fromEntries(Object.entries(map.fixed).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v)) };
  const plan = kind === 'metrics' ? await planMetrics(c, a, table, map, fileName) : await planSocialPilot(c, a, table, map, fileName);
  if (!plan.rows) fail(400, 'The file has a header row but nothing under it.');
  if (!commit) return c.json({ committed: false, mapping: map, ...planOut(plan) });
  if (!plan.inserts.length && !plan.fills.length && !plan.conflicts.length && !plan.incidents.length) fail(400, 'Nothing to import: every row is already recorded or has an error.');

  const db = c.env.DB, importId = newId(), t = nowIso(), source = kind === 'metrics' ? 'Analytics import' : 'SocialPilot';
  const { results: openConf } = await db.prepare("SELECT entity_type, entity_id, field, external_value FROM mc_sync_conflicts WHERE status = 'Open'").all<Row>();
  const newConflicts = plan.conflicts.filter(x => !openConf.some(o => o.entity_type === x.entityType && o.entity_id === x.entityId && o.field === x.field && o.external_value === x.external));
  const stmts: Stmt[] = [
    db.prepare(`INSERT INTO mc_imports (id, kind, file_name, rows_read, created_count, linked_count, skipped_count, conflict_count, mapping, undo_data, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(importId, kind, fileName, plan.rows, plan.inserts.length, plan.fills.length, plan.errors.length + plan.duplicates.length + plan.notes.length,
      newConflicts.length, JSON.stringify(map), JSON.stringify(plan.fills.map(f => ({ id: f.deliverableId, field: f.field, value: f.value }))), a.m.id, t),
    ...plan.inserts.map(x => x.stmt(importId)),
    ...newConflicts.map(x => db.prepare(`INSERT INTO mc_sync_conflicts (id, import_id, source, entity_type, entity_id, field, momentum_value, external_value, external_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(newId(), importId, source, x.entityType, x.entityId, x.field, x.momentum, x.external, x.ref, t)),
  ];
  // Fill blanks only (the WHERE keeps a value someone entered since the check), one update per field.
  const FILL_COLS: Record<string, string> = { external_id: 'external_id', scheduled_at: 'scheduled_at', published_url: 'published_url' };
  for (const f of plan.fills) {
    stmts.push(db.prepare(`UPDATE mc_deliverables SET ${FILL_COLS[f.field]} = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND ${FILL_COLS[f.field]} = ''`).bind(f.value, a.m.id, t, f.deliverableId));
    stmts.push(histStmt(c, 'content', f.contentId, `SocialPilot import (${fileName || 'export'}) filled ${f.field.replace('_', ' ')}: ${f.value}`));
  }
  stmts.push(histStmt(c, 'import', importId, 'Imported', { file: [null, fileName], added: [null, plan.inserts.length], filled: [null, plan.fills.length], conflicts: [null, newConflicts.length] }));
  await db.batch(stmts);
  for (const inc of plan.incidents) await raiseIncident(db, { source: 'SocialPilot', dedupe: `socialpilot:${inc.postId}`, title: inc.title, detail: inc.detail, link: inc.link, error: inc.detail, ownerId: inc.ownerId });
  await audit(c, kind === 'metrics' ? 'Imported marketing results' : 'Reconciled a SocialPilot export', `${fileName || 'a file'}: ${plan.inserts.length} added, ${plan.fills.length} filled, ${newConflicts.length} conflicts`);
  return c.json({ committed: true, importId, mapping: map, ...planOut(plan), conflictsOpened: newConflicts.length });
});

mccInt.get('/imports/:kind', async c => {
  const a = await access(c);
  needEditor(a);
  const kind = c.req.param('kind');
  if (!(kind in IMPORT_FIELDS)) fail(404, 'Unknown import.');
  const { results } = await c.env.DB.prepare(`SELECT i.id, i.number, i.kind, i.file_name, i.rows_read, i.created_count, i.linked_count, i.skipped_count, i.conflict_count, i.created_at, i.undone_at,
    m.name AS created_by_name, u.name AS undone_by_name FROM mc_imports i LEFT JOIN members m ON m.id = i.created_by LEFT JOIN members u ON u.id = i.undone_by
    WHERE i.kind = ? ORDER BY i.created_at DESC LIMIT 50`).bind(kind).all<Row>();
  return c.json({ imports: results.map(r => toApi(r)) });
});

/** Undo: remove the results it added and clear the blanks it filled (unless someone has changed them since). Open conflicts it raised are closed. */
mccInt.post('/imports/:kind/:id/undo', async c => {
  const a = await access(c);
  needEditor(a);
  const db = c.env.DB;
  const imp = await db.prepare('SELECT * FROM mc_imports WHERE id = ? AND kind = ?').bind(c.req.param('id'), c.req.param('kind')).first<Row>();
  if (!imp) fail(404, 'Import not found.');
  if (imp!.undone_at) fail(409, 'This import was already undone.');
  const t = nowIso(), fills = json<{ id: string; field: string; value: string }[]>(imp!.undo_data, []);
  const cols: Record<string, string> = { external_id: 'external_id', scheduled_at: 'scheduled_at', published_url: 'published_url' };
  const removed = await db.prepare('SELECT COUNT(*) AS n FROM mc_metrics WHERE import_id = ?').bind(imp!.id).first<{ n: number }>();
  await db.batch([
    db.prepare('DELETE FROM mc_metrics WHERE import_id = ?').bind(imp!.id),
    ...fills.filter(f => cols[f.field]).map(f => db.prepare(`UPDATE mc_deliverables SET ${cols[f.field]} = '', updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND ${cols[f.field]} = ?`).bind(a.m.id, t, f.id, f.value)),
    db.prepare("UPDATE mc_sync_conflicts SET status = 'Kept Momentum', resolved_by = ?, resolved_at = ?, note = 'Import undone' WHERE import_id = ? AND status = 'Open'").bind(a.m.id, t, imp!.id),
    db.prepare('UPDATE mc_imports SET undone_at = ?, undone_by = ? WHERE id = ?').bind(t, a.m.id, imp!.id),
    histStmt(c, 'import', String(imp!.id), 'Undone'),
  ]);
  await audit(c, 'Undid a marketing import', String(imp!.file_name || imp!.id));
  return c.json({ ok: true, removed: Number(removed?.n ?? 0), cleared: fills.length });
});

/* ---------------- Conflicts ---------------- */

mccInt.get('/conflicts', async c => {
  const a = await access(c);
  needEditor(a);
  const status = c.req.query('status') === 'all' ? '' : "WHERE x.status = 'Open'";
  const { results } = await c.env.DB.prepare(`SELECT x.*, m.name AS resolved_by_name, i.file_name FROM mc_sync_conflicts x LEFT JOIN members m ON m.id = x.resolved_by LEFT JOIN mc_imports i ON i.id = x.import_id
    ${status} ORDER BY x.status = 'Open' DESC, x.created_at DESC LIMIT 300`).all<Row>();
  const out = [];
  for (const x of results) {
    let label = '', link = '';
    if (x.entity_type === 'metric') {
      const m = await c.env.DB.prepare('SELECT entity_type, entity_id, metric, period_start, period_end, source FROM mc_metrics WHERE id = ?').bind(x.entity_id).first<Row>();
      if (!m) continue;
      try { const e = await seeEntity(c, a, String(m.entity_type), String(m.entity_id)); label = `${m.metric} · ${e.label} · ${m.period_start} to ${m.period_end} · ${m.source}`; link = 'mc-analytics'; } catch { continue; }
    } else {
      try { const e = await seeEntity(c, a, String(x.entity_type), String(x.entity_id)); label = e.label; link = e.link; } catch { continue; }
    }
    out.push({ ...toApi<Row>(x), label, link });
  }
  return c.json({ conflicts: out });
});

mccInt.post('/conflicts/:id/resolve', async c => {
  const a = await access(c);
  needEditor(a);
  const db = c.env.DB;
  const x = await db.prepare('SELECT * FROM mc_sync_conflicts WHERE id = ?').bind(c.req.param('id')).first<Row>();
  if (!x) fail(404, 'Conflict not found.');
  if (x!.status !== 'Open') fail(409, 'This conflict is already settled.');
  const v = await body(c, z.object({ use: z.enum(['external', 'momentum']), note: text(500) }));
  const t = nowIso(), stmts: Stmt[] = [];
  if (v.use === 'external') {
    if (x!.entity_type === 'metric') {
      const m = await db.prepare('SELECT * FROM mc_metrics WHERE id = ?').bind(x!.entity_id).first<Row>();
      if (!m) fail(409, 'That result has since been removed.');
      await seeEntity(c, a, String(m!.entity_type), String(m!.entity_id));
      stmts.push(db.prepare('UPDATE mc_metrics SET value = ?, observed_at = ?, note = ? WHERE id = ?').bind(Number(x!.external_value), today(), `Corrected from ${x!.external_ref}${v.note ? `: ${v.note}` : ''}`, m!.id));
      stmts.push(histStmt(c, 'metric', String(m!.id), `Value changed from ${x!.momentum_value} to ${x!.external_value} (conflict settled)`));
    } else if (x!.entity_type === 'deliverable') {
      const cols: Record<string, string> = { external_id: 'external_id', scheduled_at: 'scheduled_at', published_url: 'published_url' };
      const col = cols[String(x!.field)];
      if (!col) fail(400, 'That field can’t be updated from here.');
      await seeEntity(c, a, 'deliverable', String(x!.entity_id));
      const d = await db.prepare(`SELECT id, content_id, stage, ${col} AS cur FROM mc_deliverables WHERE id = ?`).bind(x!.entity_id).first<Row>();
      if (String(d!.cur) !== String(x!.momentum_value)) fail(409, `Momentum’s value has changed since (now “${d!.cur}”). Check it on the deliverable.`);
      if (col === 'external_id') {
        const other = await db.prepare('SELECT 1 FROM mc_deliverables WHERE external_id = ? AND id <> ?').bind(x!.external_value, d!.id).first();
        if (other) fail(409, 'That post ID is already recorded on another deliverable.');
      }
      if (col === 'scheduled_at' && ['Published – verified', 'Performance reviewed'].includes(String(d!.stage))) fail(409, 'This post is already verified; its scheduled time is history.');
      stmts.push(db.prepare(`UPDATE mc_deliverables SET ${col} = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ?`).bind(x!.external_value, a.m.id, t, d!.id));
      stmts.push(histStmt(c, 'content', String(d!.content_id), `${String(x!.field).replace('_', ' ')} changed from ${x!.momentum_value} to ${x!.external_value} to match SocialPilot${v.note ? `: ${v.note}` : ''}`));
    }
  }
  stmts.push(db.prepare('UPDATE mc_sync_conflicts SET status = ?, resolved_by = ?, resolved_at = ?, note = ? WHERE id = ? AND status = ?').bind(v.use === 'external' ? 'Used external' : 'Kept Momentum', a.m.id, t, v.note, x!.id, 'Open'));
  await db.batch(stmts);
  return c.json({ ok: true });
});

/* ---------------- Incidents ---------------- */

/** Open an incident, or count another occurrence of one already open. Its owner (or the managers) are told once. */
export async function raiseIncident(db: D1Database, i: { source: string; dedupe: string; title: string; detail?: string; link?: string; error: string; ownerId?: string | null }) {
  const t = nowIso();
  const open = await db.prepare("SELECT id FROM mc_incidents WHERE dedupe = ? AND status = 'Open'").bind(i.dedupe).first<Row>();
  if (open) {
    await db.prepare('UPDATE mc_incidents SET retry_count = retry_count + 1, last_error = ?, last_at = ? WHERE id = ?').bind(i.error.slice(0, 1000), t, open.id).run();
    return String(open.id);
  }
  const id = newId();
  const to = i.ownerId ? [i.ownerId] : await managerIds(db);
  await db.batch([
    db.prepare(`INSERT INTO mc_incidents (id, source, dedupe, title, detail, link, last_error, owner_id, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, i.source, i.dedupe, i.title.slice(0, 200), (i.detail ?? '').slice(0, 1000), i.link ?? '', i.error.slice(0, 1000), i.ownerId ?? null, t, t),
    ...to.map(m => rawNotice(db, m, 'Integration incident', i.title, i.detail ?? i.error, 'mc-integrations', `incident:${id}`)),
  ]);
  return id;
}
const rawNotice = (db: D1Database, memberId: string, kind: string, title: string, detail: string, link: string, dedupe: string) =>
  db.prepare('INSERT INTO mc_notices (id, member_id, kind, title, detail, link, dedupe, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (member_id, dedupe) DO NOTHING')
    .bind(newId(), memberId, kind, title.slice(0, 200), detail.slice(0, 300), link, dedupe, nowIso());

/** Marketing managers (by role, or administrators without a role); the executive when there are none. */
async function managerIds(db: D1Database): Promise<string[]> {
  const { results } = await db.prepare(`SELECT m.id, m.role, r.role AS mc_role FROM members m LEFT JOIN mc_roles r ON r.member_id = m.id
    WHERE m.active = 1 AND (m.role = 'Owner' OR m.divisions LIKE '%"marketing"%')`).all<Row>();
  const mgrs = results.filter(p => p.role !== 'Owner' && (p.mc_role ?? (p.role === 'Administrator' ? 'Manager' : '')) === 'Manager').map(p => String(p.id));
  return mgrs.length ? mgrs : results.filter(p => p.role === 'Owner').map(p => String(p.id));
}

mccInt.get('/incidents', async c => {
  const a = await access(c);
  needEditor(a);
  const all = c.req.query('status') === 'all';
  const { results } = await c.env.DB.prepare(`SELECT i.*, o.name AS owner_name, r.name AS resolved_by_name FROM mc_incidents i LEFT JOIN members o ON o.id = i.owner_id LEFT JOIN members r ON r.id = i.resolved_by
    ${all ? '' : "WHERE i.status = 'Open'"} ORDER BY i.status = 'Open' DESC, i.last_at DESC LIMIT 200`).all<Row>();
  return c.json({ incidents: results.map(r => toApi(r)) });
});

mccInt.post('/incidents/:id/:action', async c => {
  const a = await access(c);
  needEditor(a);
  const db = c.env.DB, t = nowIso();
  const i = await db.prepare('SELECT * FROM mc_incidents WHERE id = ?').bind(c.req.param('id')).first<Row>();
  if (!i) fail(404, 'Incident not found.');
  if (i!.status !== 'Open') fail(409, 'This incident is already resolved.');
  const action = c.req.param('action');
  if (action === 'assign') {
    const v = await body(c, z.object({ ownerId: z.string().nullable().default(null) }));
    await checkPerson(c, v.ownerId, 'owner');
    await db.batch([
      db.prepare('UPDATE mc_incidents SET owner_id = ? WHERE id = ?').bind(v.ownerId, i!.id),
      histStmt(c, 'incident', String(i!.id), 'Owner changed', { owner: [i!.owner_id, v.ownerId] }),
      ...notice(c, v.ownerId, 'Integration incident assigned to you', String(i!.title), String(i!.last_error), 'mc-integrations', `incident-assigned:${i!.id}:${v.ownerId}`),
    ]);
  } else if (action === 'resolve') {
    const v = await body(c, z.object({ resolution: z.string().trim().min(1, 'Say what was done').max(1000) }));
    noSecrets([v.resolution]);
    await db.batch([
      db.prepare("UPDATE mc_incidents SET status = 'Resolved', resolved_by = ?, resolved_at = ?, resolution = ? WHERE id = ?").bind(a.m.id, t, v.resolution, i!.id),
      histStmt(c, 'incident', String(i!.id), `Resolved: ${v.resolution}`),
    ]);
  } else fail(404, 'Unknown action.');
  return c.json({ ok: true });
});

/* ---------------- Integration settings ---------------- */

const SP_ACCESS = ['Not confirmed', 'Confirmed: not set up', 'Not available on our plan'] as const;
const spDefault = { apiAccess: 'Not confirmed', plan: '', notes: '', checkedOn: '' };

mccInt.get('/integrations', async c => {
  const a = await access(c);
  needEditor(a);
  const db = c.env.DB;
  const s = await db.prepare("SELECT s.value, s.updated_at, m.name AS updated_by_name FROM mc_settings s LEFT JOIN members m ON m.id = s.updated_by WHERE s.key = 'socialpilot'").first<Row>();
  const { results: ch } = await db.prepare("SELECT socialpilot, COUNT(*) AS n FROM mc_channels WHERE status <> 'Archived' GROUP BY socialpilot").all<Row>();
  const last = await db.prepare("SELECT created_at, file_name FROM mc_imports WHERE kind = 'socialpilot' AND undone_at IS NULL ORDER BY created_at DESC LIMIT 1").first<Row>();
  const counts = await db.prepare(`SELECT (SELECT COUNT(*) FROM mc_sync_conflicts WHERE status = 'Open') AS conflicts, (SELECT COUNT(*) FROM mc_incidents WHERE status = 'Open') AS incidents,
    (SELECT COUNT(*) FROM mc_deliverables WHERE stage = 'Scheduled' AND external_id = '') AS unlinked`).first<Row>();
  return c.json({
    socialpilot: { ...spDefault, ...json<Row>(s?.value, {}), updatedAt: s?.updated_at ?? null, updatedByName: s?.updated_by_name ?? null },
    accessOptions: SP_ACCESS, channels: Object.fromEntries(ch.map(r => [String(r.socialpilot), Number(r.n)])),
    lastImport: last ? toApi(last) : null, openConflicts: Number(counts?.conflicts ?? 0), openIncidents: Number(counts?.incidents ?? 0), scheduledWithoutPostId: Number(counts?.unlinked ?? 0),
    isExecutive: a.role === 'Executive', canRunAutomations: canRunAutomations(a),
  });
});

mccInt.put('/integrations/socialpilot', async c => {
  const a = await access(c);
  needExec(a, 'change integration settings');
  const v = await body(c, z.object({ apiAccess: z.enum(SP_ACCESS), plan: text(120), notes: text(2000), checkedOn: optDate }));
  noSecrets([v.plan, v.notes]);
  if (/[A-Za-z0-9_-]{32,}/.test(v.notes)) fail(400, 'That looks like a key or token. Keep credentials in the password manager, not in Momentum.');
  await c.env.DB.prepare('INSERT INTO mc_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
    .bind('socialpilot', JSON.stringify(v), a.m.id, nowIso()).run();
  await audit(c, 'Changed SocialPilot integration settings', v.apiAccess);
  return c.json({ ok: true });
});

/* ---------------- Automations ---------------- */

mccInt.get('/automations', async c => {
  const a = await access(c);
  needEditor(a);
  const db = c.env.DB;
  const { results } = await db.prepare('SELECT x.*, m.name AS updated_by_name FROM mc_automations x LEFT JOIN members m ON m.id = x.updated_by ORDER BY x.rowid').all<Row>();
  const { results: runs } = await db.prepare(`SELECT r.*, m.name AS run_by_name FROM mc_automation_runs r LEFT JOIN members m ON m.id = r.run_by ORDER BY r.started_at DESC LIMIT 60`).all<Row>();
  return c.json({
    automations: results.map(x => ({ ...toApi<Row>(x), enabled: !!x.enabled, config: json<Row>(x.config, {}), runs: runs.filter(r => r.automation_key === x.key).slice(0, 10).map(r => toApi(r)) })),
    canManage: canRunAutomations(a),
  });
});

mccInt.put('/automations/:key', async c => {
  const a = await access(c);
  if (!canRunAutomations(a)) fail(403, 'Only the marketing executive or an administrator can turn automations on or off.');
  const db = c.env.DB;
  const x = await db.prepare('SELECT * FROM mc_automations WHERE key = ?').bind(c.req.param('key')).first<Row>();
  if (!x) fail(404, 'Automation not found.');
  const v = await body(c, z.object({ enabled: z.boolean() }));
  if (!!x!.enabled === v.enabled) return c.json({ ok: true });
  await db.batch([
    db.prepare('UPDATE mc_automations SET enabled = ?, updated_by = ?, updated_at = ? WHERE key = ?').bind(v.enabled ? 1 : 0, a.m.id, nowIso(), x!.key),
    histStmt(c, 'automation', String(x!.key), v.enabled ? 'Turned on' : 'Turned off'),
  ]);
  await audit(c, `${v.enabled ? 'Turned on' : 'Turned off'} marketing automation`, String(x!.name));
  return c.json({ ok: true });
});

/** Run one automation now, to test it. The same checks apply, so nothing is created twice. */
mccInt.post('/automations/:key/run', async c => {
  const a = await access(c);
  if (!canRunAutomations(a)) fail(403, 'Only the marketing executive or an administrator can run automations.');
  const x = await c.env.DB.prepare('SELECT * FROM mc_automations WHERE key = ?').bind(c.req.param('key')).first<Row>();
  if (!x) fail(404, 'Automation not found.');
  const run = await runAutomation(c.env, String(x!.key), json<Row>(x!.config, {}), { force: true, by: a.m.id });
  return c.json(run);
});

type RunResult = { status: 'Done' | 'Nothing to do' | 'Failed'; created: number; detail: string };
const weekday = (d: string) => new Date(`${d}T12:00:00Z`).getUTCDay();
/** The first Monday–Friday of the month that d is in. */
const firstWorkingDay = (d: string) => { let x = `${d.slice(0, 7)}-01`; while ([0, 6].includes(weekday(x))) x = addDays(x, 1); return x; };
const prevMonth = (d: string) => { const [y, m] = d.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };

/** A request context for work the scheduler does: it acts as the firm's owner, and its history says it was automatic. */
async function systemContext(env: Env): Promise<Context<AppEnv> | null> {
  const r = await env.DB.prepare("SELECT * FROM members WHERE role = 'Owner' AND active = 1 ORDER BY created_at LIMIT 1").first<Row>();
  if (!r) return null;
  const m: Member = memberFromRow(r);
  return { env, get: (k: string) => (k === 'member' ? m : undefined), req: { query: () => undefined, param: () => undefined, header: () => undefined } } as unknown as Context<AppEnv>;
}

async function taskOnce(db: D1Database, templateKey: string, t: { title: string; assigneeId: string; dueDate: string; effort: number; criteria: string; notes: string; brandId?: string | null; campaignId?: string | null; deliverableId?: string | null; link: string }) {
  if (await db.prepare('SELECT 1 FROM mc_tasks WHERE template_key = ?').bind(templateKey).first()) return 0;
  const id = newId(), now = nowIso();
  await db.batch([
    db.prepare(`INSERT INTO mc_tasks (id, title, campaign_id, deliverable_id, brand_id, assignee_id, priority, due_date, effort_hours, state, required, criteria, template_key, notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'Normal', ?, ?, 'Ready', 1, ?, ?, ?, ?, ?)`).bind(id, t.title, t.campaignId ?? null, t.deliverableId ?? null, t.brandId ?? null, t.assigneeId, t.dueDate, t.effort, t.criteria, templateKey, t.notes, now, now),
    db.prepare('INSERT INTO mc_history (id, entity_type, entity_id, at, actor_id, action, changes) VALUES (?, ?, ?, ?, NULL, ?, ?)').bind(newId(), 'task', id, now, 'Created by an automation', '{}'),
    rawNotice(db, t.assigneeId, 'Task assigned to you', t.title, `Due ${t.dueDate}`, t.link, `task-assigned:${id}:${t.assigneeId}`),
  ]);
  return 1;
}

const AUTOMATIONS: Record<string, (env: Env, d: string, cfg: Row, force: boolean) => Promise<RunResult>> = {
  async 'weekly-review'(env, d, cfg, force) {
    const want = Number(cfg.weekday ?? 1);
    if (!force && weekday(d) !== want) return { status: 'Nothing to do', created: 0, detail: 'Not the review day.' };
    // The week's Monday, so a test run midweek and the Monday run don't both create one.
    const monday = addDays(d, -((weekday(d) + 6) % 7));
    let n = 0;
    for (const id of await managerIds(env.DB)) n += await taskOnce(env.DB, `auto:weekly-review:${monday}:${id}`, {
      title: `Weekly planning review (week of ${monday})`, assigneeId: id, dueDate: addDays(monday, 1), effort: 2, link: 'mc-dashboard',
      criteria: 'Each brand reviewed; next week’s deliverables and capacity set; upcoming launches checked; consolidated plan submitted',
      notes: 'Created by the weekly planning review automation. Start from the executive dashboard and Team workload.',
    });
    return n ? { status: 'Done', created: n, detail: `${n} review task${n === 1 ? '' : 's'} for the week of ${monday}.` } : { status: 'Nothing to do', created: 0, detail: `Review tasks for the week of ${monday} already exist.` };
  },
  async 'monthly-report'(env, d, _cfg, force) {
    if (!force && d < firstWorkingDay(d)) return { status: 'Nothing to do', created: 0, detail: 'Waiting for the first working day.' };
    const period = prevMonth(d), db = env.DB;
    let created = 0, reportId = String((await db.prepare('SELECT id FROM mc_reports WHERE period = ?').bind(period).first<Row>())?.id ?? '');
    if (!reportId) {
      const c = await systemContext(env);
      if (!c) return { status: 'Failed', created: 0, detail: 'No active owner account to prepare the report as.' };
      const snap = await buildSnapshot(c, await access(c), period);
      reportId = newId();
      const t = nowIso(), owner = c.get('member').id;
      await db.batch([
        db.prepare('INSERT INTO mc_reports (id, period, snapshot, generated_at, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (period) DO NOTHING')
          .bind(reportId, period, JSON.stringify(snap), t, owner, t, owner, t),
        db.prepare('INSERT INTO mc_history (id, entity_type, entity_id, at, actor_id, action, changes) VALUES (?, ?, ?, ?, NULL, ?, ?)').bind(newId(), 'report', reportId, t, `Report for ${period} started by the monthly report automation`, '{}'),
      ]);
      created++;
    }
    for (const id of await managerIds(db)) created += await taskOnce(db, `auto:monthly-report:${period}:${id}`, {
      title: `Write up the marketing report for ${period}`, assigneeId: id, dueDate: addDays(firstWorkingDay(d), 4), effort: 3, link: `mc-report/${reportId}`,
      criteria: 'Executive summary, risks, decisions required and next-month plan written; report submitted for approval',
      notes: 'Created by the monthly report automation. The figures are drafted in Reporting › Monthly reports; refresh them before submitting.',
    });
    return created ? { status: 'Done', created, detail: `Report for ${period} and write-up tasks.` } : { status: 'Nothing to do', created: 0, detail: `The ${period} report and its tasks already exist.` };
  },
  async 'metric-capture'(env, d, cfg) {
    const days = (Array.isArray(cfg.days) ? cfg.days : [7, 30]).map(Number).filter(n => n > 0 && n <= 365);
    const db = env.DB;
    // Only marks reached in the last week, so switching this on never floods anyone with old posts.
    const oldest = addDays(d, -Math.max(...days) - 7);
    const { results } = await db.prepare(`SELECT d.id, d.owner_id, d.brand_id, d.verified_at, d.published_url, co.id AS content_id, co.title, co.campaign_id, COALESCE(co.owner_id, co.created_by) AS content_owner, ch.platform
      FROM mc_deliverables d JOIN mc_content co ON co.id = d.content_id JOIN mc_channels ch ON ch.id = d.channel_id
      WHERE d.verified_at IS NOT NULL AND substr(d.verified_at, 1, 10) >= ? AND d.stage <> 'Cancelled'`).bind(oldest).all<Row>();
    let n = 0;
    for (const x of results) for (const k of days) {
      const mark = addDays(String(x.verified_at).slice(0, 10), k);
      const who = String(x.owner_id ?? x.content_owner ?? '');
      if (mark > d || mark < addDays(d, -7) || !who) continue;
      n += await taskOnce(db, `auto:results:${k}:${x.id}`, {
        title: `Record ${k}-day results: ${x.title} · ${x.platform}`, assigneeId: who, dueDate: addDays(mark, 2), effort: 0.5, link: 'my-work',
        brandId: String(x.brand_id), campaignId: (x.campaign_id as string) ?? null, deliverableId: String(x.id),
        criteria: 'Results recorded in Analytics with the source and the date they were read', notes: `Public post: ${x.published_url || 'not recorded'}`,
      });
    }
    return n ? { status: 'Done', created: n, detail: `${n} results task${n === 1 ? '' : 's'}.` } : { status: 'Nothing to do', created: 0, detail: 'No posts reached a results date.' };
  },
};

export async function runAutomation(env: Env, key: string, cfg: Row, opts: { force?: boolean; by?: string | null } = {}): Promise<RunResult & { id: string }> {
  const db = env.DB, id = newId(), started = nowIso(), d = businessDate();
  const fn = AUTOMATIONS[key];
  let r: RunResult;
  try {
    r = fn ? await fn(env, d, cfg, !!opts.force) : { status: 'Failed', created: 0, detail: 'Unknown automation.' };
  } catch (e) {
    r = { status: 'Failed', created: 0, detail: (e as Error).message.slice(0, 500) };
  }
  // The scheduler logs only runs that did something or failed; a test run is always logged.
  if (opts.by || r.status !== 'Nothing to do') {
    await db.prepare('INSERT INTO mc_automation_runs (id, automation_key, started_at, finished_at, status, created_count, detail, run_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, key, started, nowIso(), r.status, r.created, r.detail, opts.by ?? null).run();
  }
  if (r.status === 'Failed') await raiseIncident(db, { source: 'Automation', dedupe: `automation:${key}`, title: `Automation failed: ${key}`, detail: r.detail, link: 'mc-integrations', error: r.detail });
  else await db.prepare("UPDATE mc_incidents SET status = 'Resolved', resolved_at = ?, resolution = 'The next run succeeded.' WHERE dedupe = ? AND status = 'Open'").bind(nowIso(), `automation:${key}`).run();
  return { id, ...r };
}

/** Once a minute from the server: each switched-on automation is checked at most once per business day. */
export async function runMarketingScheduler(env: Env) {
  const d = businessDate(), db = env.DB;
  const { results } = await db.prepare('SELECT * FROM mc_automations WHERE enabled = 1').all<Row>();
  let created = 0;
  for (const x of results) {
    if (x.last_run_at && String(x.last_run_at) === d) continue;
    await db.prepare('UPDATE mc_automations SET last_run_at = ? WHERE key = ?').bind(d, x.key).run();
    const r = await runAutomation(env, String(x.key), json<Row>(x.config, {}));
    created += r.created;
  }
  return { created };
}

/* ---------------- Attention Centre ---------------- */

/** Phase 4 alerts: open incidents and conflicts for managers, targets waiting for the executive. */
export async function mccAlerts4(c: Context<AppEnv>) {
  const a = await access(c);
  const out: { key: string; kind: string; title: string; detail: string; date: string; link: string }[] = [];
  const db = c.env.DB;
  const { results: inc } = await db.prepare("SELECT id, title, last_error, retry_count, owner_id, last_at FROM mc_incidents WHERE status = 'Open'").all<Row>();
  for (const i of inc) if (i.owner_id === a.m.id || (!i.owner_id && isEditor(a)))
    out.push({ key: `mc-incident:${i.id}`, kind: 'Integration incident', title: String(i.title), detail: `${i.last_error}${Number(i.retry_count) ? ` · seen ${Number(i.retry_count) + 1} times` : ''}`, date: String(i.last_at).slice(0, 10), link: 'mc-integrations' });
  if (isEditor(a)) {
    const n = await db.prepare("SELECT COUNT(*) AS n, MIN(created_at) AS since FROM mc_sync_conflicts WHERE status = 'Open'").first<Row>();
    if (Number(n?.n)) out.push({ key: `mc-conflicts:${n!.since}`, kind: 'Import conflicts to review', title: `${n!.n} value${Number(n!.n) === 1 ? '' : 's'} disagree with an import`, detail: 'Nothing was overwritten. Choose which value is right.', date: String(n!.since).slice(0, 10), link: 'mc-integrations' });
  }
  if (a.role === 'Executive') {
    const { results } = await db.prepare("SELECT id, metric, entity_type, entity_id, submitted_at FROM mc_objectives WHERE status = 'Proposed'").all<Row>();
    for (const o of results) {
      try { const e = await seeEntity(c, a, String(o.entity_type), String(o.entity_id)); out.push({ key: `mc-objective:${o.id}:${o.submitted_at}`, kind: 'Target to approve', title: `${o.metric}: ${e.label}`, detail: 'Submitted for approval', date: String(o.submitted_at).slice(0, 10), link: 'mc-analytics' }); } catch { /* not visible */ }
    }
  }
  return out;
}
