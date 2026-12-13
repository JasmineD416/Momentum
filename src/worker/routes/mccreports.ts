import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';
import { ASSET_TYPES, EXEC_ASSET_TYPES, LAUNCH_ITEMS, SPECIALIST_CHECKS, SPECIALIST_KINDS, specialistKind, type SpecialistKind } from '../../shared/mcc';
import { addDays } from '../../shared/time';
import type { AppEnv } from '../env';
import { audit, body, businessDate, csvCell, fail, httpsUrl, newId, nowIso, optDate, rev, text, toApi } from '../util';
import { access, checkPerson, diff, histStmt, historyFor, launchProblems, marketingPeople, noSecrets, pathOf, seeBrand, type Access, type Row } from './mcc';
import {
  approvalContext, canDecide, canEditCampaign, descendantsOf, isEditor, inScope, json, loadCampaigns, loadSettings, loadTasks, notice, seeCampaign, type Campaign, type TaskOut,
} from './mccops';
import { FIELDS, loadSpecialist, specialistProblems, type Check } from './mccspecial';
import { headlineKpi, kpiOut } from './mcckpi';

/**
 * Marketing Command Centre, Phase 3: brand launch gates, the asset library, specialist workflows, team workload, budget against
 * spend, the executive dashboard, brand work summaries and monthly reports. Counts are always worked out from the records
 * they summarise, so every number can be opened to the exact records behind it. Missing measures read "unavailable", never zero.
 */
export const mccReports = new Hono<AppEnv>();

const today = () => businessDate();
const needEditor = (a: Access) => { if (!isEditor(a)) fail(403, 'Only marketing managers and the executive can do this.'); };
const needExec = (a: Access, what: string) => { if (a.role !== 'Executive') fail(403, `Only the marketing executive can ${what}.`); };
const tops = (a: Access) => a.brands.filter(b => !b.parent_id && a.visible(b.id));
const nameOf = (people: Row[], id: unknown) => (id ? String(people.find(p => p.id === id)?.name ?? '') : '') || null;
type Item = { title: string; detail: string; link: string };

/* ---------------- Brand launch tracker ---------------- */

type Launch = Row & { brand_id: string; checklist: string; channel_plan: string; rev: number; approved_at: string | null; ready_at: string | null; legal_cleared_at: string | null };
async function loadLaunch(c: Context<AppEnv>, brandId: string) {
  return c.env.DB.prepare(`SELECT l.*, r.name AS ready_by_name, ap.name AS approved_by_name, lc.name AS legal_cleared_by_name FROM mc_launches l
    LEFT JOIN members r ON r.id = l.ready_by LEFT JOIN members ap ON ap.id = l.approved_by LEFT JOIN members lc ON lc.id = l.legal_cleared_by WHERE l.brand_id = ?`).bind(brandId).first<Launch>();
}
const launchOut = (l: Launch | null) => l ? { ...toApi<Row>(l), checklist: json<Record<string, Row>>(l.checklist, {}) } : null;

mccReports.get('/launches', async c => {
  const a = await access(c);
  const { results } = await c.env.DB.prepare('SELECT * FROM mc_launches').all<Launch>();
  const people = await marketingPeople(c);
  const rows = [];
  for (const b of a.brands) {
    if (!a.visible(b.id)) continue;
    const l = results.find(x => x.brand_id === b.id) ?? null;
    const pending = b.status === 'Planned' || b.status === 'In development';
    if (!pending && !l) continue;
    const list = json<Record<string, { state?: string }>>(l?.checklist, {});
    rows.push({
      id: b.id, path: pathOf(a, b.id), name: b.name, category: b.category, status: b.status, launchDate: b.launch_date, owner: nameOf(people, b.owner_id),
      done: LAUNCH_ITEMS.filter(k => ['Done', 'Not applicable'].includes(String(list[k]?.state ?? ''))).length, total: LAUNCH_ITEMS.length,
      ready: !!l?.ready_at, approved: !!l?.approved_at, legalCleared: !!l?.legal_cleared_at, missed: pending && !!b.launch_date && String(b.launch_date) < today(),
      problems: pending ? await launchProblems(c, b) : [],
    });
  }
  return c.json({ launches: rows, canEdit: isEditor(a), isExecutive: a.role === 'Executive' });
});

mccReports.get('/launches/:id', async c => {
  const a = await access(c);
  const b = seeBrand(a, c.req.param('id'));
  const l = await loadLaunch(c, b.id);
  const assets = await loadAssets(c, a, descendantsOfUp(a, b.id));
  return c.json({
    brand: { ...toApi<Row>(b), path: pathOf(a, b.id), practiceAreas: json<string[]>(b.practice_areas, []) },
    launch: launchOut(l), problems: b.status === 'Planned' || b.status === 'In development' ? await launchProblems(c, b) : [],
    assets: assets.filter(x => x.status === 'Approved'), history: await historyFor(c, 'launch', b.id),
    canEdit: isEditor(a), isExecutive: a.role === 'Executive', items: LAUNCH_ITEMS,
  });
});
/** The brand itself and everything above it: assets approved for a parent apply to the sub-brand. */
const descendantsOfUp = (a: Access, id: string) => { const out: string[] = []; for (let b = a.byId.get(id); b; b = b.parent_id ? a.byId.get(b.parent_id) : undefined) out.push(b.id); return out; };

const launchIn = z.object({
  checklist: z.record(z.enum(LAUNCH_ITEMS), z.object({ state: z.enum(['', 'Done', 'Not applicable']).default(''), assetId: z.string().nullable().default(null), note: text(500) })).default({}),
  channelPlan: text(4000), licensingRef: text(200), entityName: text(200), advertisingNote: text(2000), firstReviewDate: optDate, notes: text(2000),
  rev: z.number().int().min(0),
});

mccReports.put('/launches/:id', async c => {
  const a = await access(c);
  needEditor(a);
  const b = seeBrand(a, c.req.param('id'));
  const v = await body(c, launchIn);
  noSecrets([v.licensingRef, v.notes, v.channelPlan, v.advertisingNote]);
  const l = await loadLaunch(c, b.id);
  if ((l?.rev ?? 0) !== v.rev) fail(409, 'This launch was changed by someone else since you opened it. Refresh and try again.');
  const before = json<Record<string, Row>>(l?.checklist, {});
  const t = nowIso(), list: Record<string, Row> = {};
  for (const k of LAUNCH_ITEMS) {
    const it = v.checklist[k];
    if (!it?.state) continue;
    if (it.state === 'Not applicable' && !it.note) fail(400, `${k}: say why it doesn’t apply.`);
    if (it.assetId) {
      const as = await c.env.DB.prepare('SELECT status FROM mc_assets WHERE id = ?').bind(it.assetId).first<Row>();
      if (!as) fail(400, `${k}: that asset wasn’t found.`);
    }
    const old = before[k];
    const same = old && old.state === it.state && (old.assetId ?? null) === it.assetId && (old.note ?? '') === it.note;
    list[k] = same ? old : { ...it, by: a.m.id, at: t };
  }
  const after: Row = { checklist: JSON.stringify(list), channel_plan: v.channelPlan, licensing_ref: v.licensingRef, entity_name: v.entityName, advertising_note: v.advertisingNote, first_review_date: v.firstReviewDate, notes: v.notes };
  const changes = diff((l ?? {}) as Row, after, Object.keys(after));
  if (!Object.keys(changes).length) return c.json({ ok: true, rev: v.rev });
  // A substantive change after sign-off sends it back: readiness and approval no longer describe what is recorded.
  const substantive = ['checklist', 'channel_plan', 'licensing_ref', 'entity_name', 'advertising_note'].some(k => k in changes);
  const legalChanged = ['licensing_ref', 'entity_name', 'advertising_note'].some(k => k in changes);
  const resets: string[] = [];
  if (substantive && l?.approved_at) resets.push('approved_by = NULL, approved_at = NULL');
  if (substantive && l?.ready_at) resets.push('ready_by = NULL, ready_at = NULL');
  if (legalChanged && l?.legal_cleared_at) resets.push('legal_cleared_by = NULL, legal_cleared_at = NULL');
  const stmts = [];
  if (!l) stmts.push(c.env.DB.prepare(`INSERT INTO mc_launches (brand_id, checklist, channel_plan, licensing_ref, entity_name, advertising_note, first_review_date, notes, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(b.id, after.checklist, v.channelPlan, v.licensingRef, v.entityName, v.advertisingNote, v.firstReviewDate, v.notes, a.m.id, t));
  else stmts.push(c.env.DB.prepare(`UPDATE mc_launches SET checklist = ?, channel_plan = ?, licensing_ref = ?, entity_name = ?, advertising_note = ?, first_review_date = ?, notes = ?,
    ${resets.map(r => `${r}, `).join('')}updated_by = ?, updated_at = ?, rev = rev + 1 WHERE brand_id = ? AND rev = ?`)
    .bind(after.checklist, v.channelPlan, v.licensingRef, v.entityName, v.advertisingNote, v.firstReviewDate, v.notes, a.m.id, t, b.id, v.rev));
  if ('checklist' in changes) changes.checklist = ['…', 'updated'];
  stmts.push(histStmt(c, 'launch', b.id, resets.length ? 'Launch plan changed; sign-offs need redoing' : 'Launch plan edited', changes));
  await c.env.DB.batch(stmts);
  return c.json({ ok: true, rev: v.rev + 1, reset: resets.length > 0 });
});

mccReports.post('/launches/:id/:action', async c => {
  const a = await access(c);
  const b = seeBrand(a, c.req.param('id'));
  const action = c.req.param('action');
  const l = await loadLaunch(c, b.id);
  const v = await body(c, z.object({ comment: text(1000), decision: z.enum(['Approve', 'Return']).default('Approve') }));
  const t = nowIso(), db = c.env.DB, path = pathOf(a, b.id);
  if (!l && action !== 'activate') fail(400, 'Fill in the launch plan first.');
  if (action === 'ready') {
    needEditor(a);
    const p = (await launchProblems(c, b)).filter(x => !x.includes('approved by the executive') && !x.includes('legal clearance'));
    if (p.length) fail(409, `Not ready yet. ${p.join(' ')}`);
    const execs = (await marketingPeople(c)).filter(p => p.role === 'Owner').map(p => p.id);
    await db.batch([db.prepare('UPDATE mc_launches SET ready_by = ?, ready_at = ?, rev = rev + 1 WHERE brand_id = ?').bind(a.m.id, t, b.id), histStmt(c, 'launch', b.id, `Submitted as ready${v.comment ? `: ${v.comment}` : ''}`),
      ...execs.flatMap(id => notice(c, id, 'Brand launch to approve', path, v.comment || 'Launch checklist complete', 'mc-launches', `launch-ready:${b.id}:${t}`))]);
  } else if (action === 'legal') {
    needExec(a, 'record legal clearance');
    if (b.category !== 'Jurisdiction') fail(400, 'Legal clearance applies to legal jurisdictions.');
    if (!l!.licensing_ref || !l!.entity_name) fail(400, 'Record the licensing reference and the entity first.');
    if (!json<string[]>(b.practice_areas, []).length) fail(400, 'Record the practice areas authorized for marketing on the brand first.');
    await db.batch([db.prepare('UPDATE mc_launches SET legal_cleared_by = ?, legal_cleared_at = ?, rev = rev + 1 WHERE brand_id = ?').bind(a.m.id, t, b.id),
      histStmt(c, 'launch', b.id, `Legal clearance recorded (${json<string[]>(b.practice_areas, []).join(', ')})${v.comment ? `: ${v.comment}` : ''}`)]);
    await audit(c, 'Recorded legal marketing clearance', path);
  } else if (action === 'decide') {
    needExec(a, 'approve a brand launch');
    if (!l!.ready_at) fail(409, 'The launch hasn’t been submitted as ready.');
    if (v.decision === 'Return' && !v.comment) fail(400, 'Say what needs to change.');
    await db.batch([
      v.decision === 'Approve' ? db.prepare('UPDATE mc_launches SET approved_by = ?, approved_at = ?, rev = rev + 1 WHERE brand_id = ?').bind(a.m.id, t, b.id)
        : db.prepare('UPDATE mc_launches SET ready_by = NULL, ready_at = NULL, approved_by = NULL, approved_at = NULL, rev = rev + 1 WHERE brand_id = ?').bind(b.id),
      histStmt(c, 'launch', b.id, `${v.decision === 'Approve' ? 'Launch approved' : 'Launch returned'}${v.comment ? `: ${v.comment}` : ''}`),
      ...notice(c, l!.ready_by, v.decision === 'Approve' ? 'Brand launch approved' : 'Brand launch returned', path, v.comment, 'mc-launches', `launch-decided:${b.id}:${t}`),
    ]);
    await audit(c, v.decision === 'Approve' ? 'Approved brand launch' : 'Returned brand launch', path);
  } else if (action === 'activate') {
    needEditor(a);
    if (b.status !== 'Planned' && b.status !== 'In development') fail(409, `${b.name} is ${b.status.toLowerCase()}.`);
    const p = await launchProblems(c, b);
    if (p.length) fail(409, `${b.name} can’t go active yet. ${p.join(' ')}`);
    await db.batch([
      db.prepare("UPDATE mc_brands SET status = 'Active', launch_date = CASE WHEN launch_date = '' THEN ? ELSE launch_date END, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ?").bind(today(), a.m.id, t, b.id),
      histStmt(c, 'brand', b.id, 'Launched (active)', { status: [b.status, 'Active'] }), histStmt(c, 'launch', b.id, 'Brand made active'),
    ]);
    await audit(c, 'Launched marketing brand', path, a.isRestricted(b.id) ? 'properties' : 'general');
  } else fail(404, 'Unknown action.');
  return c.json({ ok: true });
});

/* ---------------- Asset library ---------------- */

type Asset = Row & { id: string; title: string; asset_type: string; status: string; version: number; rev: number; brandIds: string[]; created_by: string | null; expires_on: string };
async function loadAssets(c: Context<AppEnv>, a: Access, brandIds?: string[], where = '', args: unknown[] = []): Promise<Asset[]> {
  const { results } = await c.env.DB.prepare(`SELECT s.*, o.name AS owner_name, ap.name AS approved_by_name, d.title AS doc_title, d.section AS doc_section FROM mc_assets s
    LEFT JOIN members o ON o.id = s.owner_id LEFT JOIN members ap ON ap.id = s.approved_by LEFT JOIN team_docs d ON d.id = s.team_doc_id ${where} ORDER BY s.title COLLATE NOCASE`).bind(...args).all<Row>();
  const { results: links } = await c.env.DB.prepare('SELECT * FROM mc_asset_brands').all<Row>();
  return results.flatMap(r => {
    const ids = links.filter(l => l.asset_id === r.id).map(l => String(l.brand_id));
    if (ids.some(id => !a.visible(id))) return []; // restricted brand assets stay with authorized staff
    if (brandIds && !ids.some(id => brandIds.includes(id))) return [];
    return [{ ...r, brandIds: ids } as unknown as Asset];
  });
}
const assetOut = (a: Access, s: Asset) => ({ ...toApi<Row>(s), brandIds: s.brandIds, brands: s.brandIds.map(id => ({ id, path: pathOf(a, id) })),
  expired: !!s.expires_on && String(s.expires_on) < today(), expiresSoon: !!s.expires_on && String(s.expires_on) >= today() && String(s.expires_on) <= addDays(today(), 30) });
async function seeAsset(c: Context<AppEnv>, a: Access, id: string) {
  const [s] = await loadAssets(c, a, undefined, 'WHERE s.id = ?', [id]);
  if (!s) fail(404, 'Asset not found.');
  return s!;
}
const canEditAsset = (a: Access, s: Pick<Asset, 'brandIds'> & { owner_id?: unknown }) => isEditor(a) || s.owner_id === a.m.id || (a.role === 'Contributor' && inScope(a, s.brandIds));
const canApproveAsset = (a: Access, s: Asset) => a.role === 'Executive' || (a.role === 'Manager' && !EXEC_ASSET_TYPES.includes(s.asset_type) && s.updated_by !== a.m.id);

mccReports.get('/assets', async c => {
  const a = await access(c);
  const brand = c.req.query('brand');
  const list = await loadAssets(c, a, brand ? descendantsOf(a, brand) : undefined);
  return c.json({ assets: list.map(s => ({ ...assetOut(a, s), canApprove: canApproveAsset(a, s), canEdit: canEditAsset(a, s) })) });
});
mccReports.get('/assets/files', async c => {
  await access(c);
  const { results } = await c.env.DB.prepare("SELECT id, title, section, kind, division FROM team_docs WHERE section IN ('brand', 'documents') ORDER BY section, title COLLATE NOCASE").all<Row>();
  return c.json({ files: results.map(r => toApi(r)) });
});
mccReports.get('/assets/:id', async c => {
  const a = await access(c);
  const s = await seeAsset(c, a, c.req.param('id'));
  const { results: versions } = await c.env.DB.prepare(`SELECT v.*, m.name AS created_by_name, ap.name AS approved_by_name, d.title AS doc_title FROM mc_asset_versions v LEFT JOIN members m ON m.id = v.created_by
    LEFT JOIN members ap ON ap.id = v.approved_by LEFT JOIN team_docs d ON d.id = v.team_doc_id WHERE v.asset_id = ? ORDER BY v.version DESC`).bind(s.id).all<Row>();
  return c.json({ asset: { ...assetOut(a, s), canApprove: canApproveAsset(a, s), canEdit: canEditAsset(a, s) }, versions: versions.map(v => toApi(v)), history: await historyFor(c, 'asset', s.id) });
});

const assetIn = z.object({
  title: z.string().trim().min(1, 'is required').max(200), assetType: z.enum(ASSET_TYPES), brandIds: z.array(z.string()).min(1, 'Choose at least one brand.').max(40),
  ownerId: z.string().nullable().default(null), usageRights: text(1000), expiresOn: optDate, notes: text(2000),
});
const fileIn = z.object({ link: httpsUrl, teamDocId: z.string().nullable().default(null), note: text(300) });
async function checkFile(c: Context<AppEnv>, v: z.infer<typeof fileIn>) {
  if (!v.link && !v.teamDocId) fail(400, 'Give a link or choose a file from Letterhead & logos or Team documents.');
  if (v.teamDocId && !(await c.env.DB.prepare("SELECT 1 FROM team_docs WHERE id = ? AND section IN ('brand', 'documents')").bind(v.teamDocId).first())) fail(400, 'That file wasn’t found.');
}
async function checkAssetIn(c: Context<AppEnv>, a: Access, v: z.infer<typeof assetIn>) {
  for (const id of v.brandIds) seeBrand(a, id);
  if (!isEditor(a) && !(a.role === 'Contributor' && v.brandIds.every(id => a.scope.has(id)))) fail(403, 'You can add assets only for the brands you are assigned to.');
  await checkPerson(c, v.ownerId, 'owner');
  noSecrets([v.notes, v.usageRights]);
}

mccReports.post('/assets', async c => {
  const a = await access(c);
  const v = await body(c, assetIn.merge(fileIn));
  await checkAssetIn(c, a, v);
  await checkFile(c, v);
  const id = newId(), t = nowIso(), db = c.env.DB;
  await db.batch([
    db.prepare(`INSERT INTO mc_assets (id, title, asset_type, link, team_doc_id, owner_id, usage_rights, expires_on, notes, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, v.title, v.assetType, v.link, v.teamDocId, v.ownerId, v.usageRights, v.expiresOn, v.notes, a.m.id, t, a.m.id, t),
    db.prepare('INSERT INTO mc_asset_versions (id, asset_id, version, link, team_doc_id, note, created_by, created_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?)').bind(newId(), id, v.link, v.teamDocId, v.note, a.m.id, t),
    ...[...new Set(v.brandIds)].map(b => db.prepare('INSERT INTO mc_asset_brands (asset_id, brand_id) VALUES (?, ?)').bind(id, b)),
    histStmt(c, 'asset', id, `Added (${v.brandIds.map(b => pathOf(a, b)).join('; ')})`),
  ]);
  return c.json({ id }, 201);
});

mccReports.put('/assets/:id', async c => {
  const a = await access(c);
  const s = await seeAsset(c, a, c.req.param('id'));
  if (!canEditAsset(a, s)) fail(403, 'You can edit assets you own or assets for your brands.');
  const v = await body(c, assetIn.extend({ rev }));
  if (s.rev !== v.rev) fail(409, 'This asset was changed by someone else since you opened it. Refresh and try again.');
  await checkAssetIn(c, a, v);
  const after: Row = { title: v.title, asset_type: v.assetType, owner_id: v.ownerId, usage_rights: v.usageRights, expires_on: v.expiresOn, notes: v.notes };
  const changes = diff(s, after, Object.keys(after));
  const brandsChanged = JSON.stringify([...s.brandIds].sort()) !== JSON.stringify([...new Set(v.brandIds)].sort());
  if (brandsChanged) changes.brands = [s.brandIds.map(b => pathOf(a, b)).join('; '), v.brandIds.map(b => pathOf(a, b)).join('; ')];
  // Changing the type of an approved asset to one only the executive approves needs a fresh approval.
  const reapprove = s.status === 'Approved' && v.assetType !== s.asset_type && EXEC_ASSET_TYPES.includes(v.assetType) && a.role !== 'Executive';
  const db = c.env.DB;
  await db.batch([
    db.prepare(`UPDATE mc_assets SET title = ?, asset_type = ?, owner_id = ?, usage_rights = ?, expires_on = ?, notes = ?${reapprove ? ", status = 'Draft', approved_by = NULL, approved_at = NULL" : ''}, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
      .bind(v.title, v.assetType, v.ownerId, v.usageRights, v.expiresOn, v.notes, a.m.id, nowIso(), s.id, v.rev),
    ...(brandsChanged ? [db.prepare('DELETE FROM mc_asset_brands WHERE asset_id = ?').bind(s.id), ...[...new Set(v.brandIds)].map(b => db.prepare('INSERT INTO mc_asset_brands (asset_id, brand_id) VALUES (?, ?)').bind(s.id, b))] : []),
    ...(Object.keys(changes).length ? [histStmt(c, 'asset', s.id, reapprove ? 'Edited; needs approval again' : 'Edited', changes)] : []),
  ]);
  return c.json({ ok: true, rev: v.rev + 1 });
});

mccReports.post('/assets/:id/:action', async c => {
  const a = await access(c);
  const s = await seeAsset(c, a, c.req.param('id'));
  const action = c.req.param('action'), db = c.env.DB, t = nowIso();
  if (action === 'version') {
    if (!canEditAsset(a, s)) fail(403, 'You can update assets you own or assets for your brands.');
    const v = await body(c, fileIn.extend({ rev }));
    if (s.rev !== v.rev) fail(409, 'This asset was changed by someone else since you opened it. Refresh and try again.');
    await checkFile(c, v);
    const n = s.version + 1;
    await db.batch([
      db.prepare("UPDATE mc_assets SET version = ?, link = ?, team_doc_id = ?, status = 'Draft', approved_by = NULL, approved_at = NULL, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?")
        .bind(n, v.link, v.teamDocId, a.m.id, t, s.id, v.rev),
      db.prepare('INSERT INTO mc_asset_versions (id, asset_id, version, link, team_doc_id, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(newId(), s.id, n, v.link, v.teamDocId, v.note, a.m.id, t),
      histStmt(c, 'asset', s.id, `Version ${n} added; needs approval${v.note ? ` (${v.note})` : ''}`),
    ]);
    return c.json({ ok: true, version: n });
  }
  if (action === 'approve') {
    if (s.status !== 'Draft') fail(409, `This asset is ${s.status.toLowerCase()}.`);
    if (!canApproveAsset(a, s)) fail(403, EXEC_ASSET_TYPES.includes(s.asset_type) ? `Only the executive approves ${s.asset_type.toLowerCase()} assets (brand identity and disclaimers).` : 'Someone other than the person who last changed it must approve it.');
    if (!s.usage_rights) fail(400, 'Record the usage rights before approving.');
    await db.batch([
      db.prepare("UPDATE mc_assets SET status = 'Approved', approved_by = ?, approved_at = ?, rev = rev + 1 WHERE id = ?").bind(a.m.id, t, s.id),
      db.prepare('UPDATE mc_asset_versions SET approved_by = ?, approved_at = ? WHERE asset_id = ? AND version = ?').bind(a.m.id, t, s.id, s.version),
      histStmt(c, 'asset', s.id, `Version ${s.version} approved`),
    ]);
    return c.json({ ok: true });
  }
  if (action === 'archive' || action === 'restore') {
    if (!isEditor(a)) fail(403, 'Only managers and the executive archive assets.');
    const v = await body(c, z.object({ reason: text(500) }));
    if (action === 'archive' && !v.reason) fail(400, 'Say why it is being archived.');
    if (action === 'archive' && s.status === 'Archived') fail(409, 'Already archived.');
    if (action === 'restore' && s.status !== 'Archived') fail(409, 'This asset isn’t archived.');
    await db.batch([
      action === 'archive' ? db.prepare("UPDATE mc_assets SET status = 'Archived', archived_reason = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ?").bind(v.reason, a.m.id, t, s.id)
        : db.prepare("UPDATE mc_assets SET status = 'Draft', approved_by = NULL, approved_at = NULL, archived_reason = '', updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ?").bind(a.m.id, t, s.id),
      histStmt(c, 'asset', s.id, action === 'archive' ? `Archived: ${v.reason}` : 'Restored; needs approval again'),
    ]);
    return c.json({ ok: true });
  }
  fail(404, 'Unknown action.');
});

/* ---------------- Specialist workflows ---------------- */

async function editions(c: Context<AppEnv>) {
  const { results } = await c.env.DB.prepare(`SELECT e.id, e.code, e.status, b.title, (SELECT COUNT(*) FROM pub_formats f WHERE f.edition_id = e.id AND f.status = 'Live' AND f.url <> '') AS live
    FROM pub_editions e JOIN pub_versions v ON v.id = e.version_id JOIN pub_books b ON b.id = v.book_id WHERE e.archived_at IS NULL ORDER BY b.title COLLATE NOCASE, e.code`).all<Row>();
  return results.map(r => ({ id: r.id, label: `${r.title} (${r.code})`, status: r.status, live: Number(r.live) > 0 }));
}
async function specialistOut(c: Context<AppEnv>, a: Access, ca: Campaign, eds?: Awaited<ReturnType<typeof editions>>) {
  const sp = await loadSpecialist(c.env.DB, ca.id, String(ca.campaign_type ?? ''));
  if (!sp) return null;
  const edition = sp.kind === 'Publishing' && sp.fields.editionId ? (eds ?? await editions(c)).find(e => e.id === sp.fields.editionId) ?? null : null;
  return { kind: sp.kind, fields: sp.fields, checks: sp.checks, rev: sp.rev, problems: await specialistProblems(c.env.DB, ca), edition,
    checkList: SPECIALIST_CHECKS[sp.kind].map(([key, label, who]) => ({ key, label, who, done: sp.checks[key] ?? null, canSign: who === 'executive' ? a.role === 'Executive' : canEditCampaign(a, ca) })) };
}

mccReports.get('/specialist', async c => {
  const a = await access(c);
  const kind = c.req.query('kind') as SpecialistKind | undefined;
  if (kind && !SPECIALIST_KINDS.includes(kind)) fail(400, 'Unknown workflow.');
  const eds = await editions(c);
  const out: Row[] = [];
  for (const ca of await loadCampaigns(c, a)) {
    const k = specialistKind(String(ca.campaign_type ?? ''));
    if (!k || (kind && k !== kind) || ca.stage === 'Archived') continue;
    out.push({ id: ca.id, name: ca.name, stage: ca.stage, ownerName: ca.owner_name, startDate: ca.start_date, endDate: ca.end_date, brands: ca.brandIds.map(b => pathOf(a, b)), ...(await specialistOut(c, a, ca, eds))! });
  }
  return c.json({ campaigns: out, counts: Object.fromEntries(SPECIALIST_KINDS.map(k => [k, out.filter(x => x.kind === k).length])) });
});

mccReports.get('/campaigns/:id/specialist', async c => {
  const a = await access(c);
  const ca = await seeCampaign(c, a, c.req.param('id'));
  const sp = await specialistOut(c, a, ca);
  return c.json({ specialist: sp, editions: sp?.kind === 'Publishing' ? await editions(c) : [], canEdit: canEditCampaign(a, ca) });
});

mccReports.put('/campaigns/:id/specialist', async c => {
  const a = await access(c);
  const ca = await seeCampaign(c, a, c.req.param('id'));
  if (!canEditCampaign(a, ca)) fail(403, 'You can’t edit this campaign.');
  const sp = await loadSpecialist(c.env.DB, ca.id, String(ca.campaign_type ?? ''));
  if (!sp) fail(400, 'This campaign type has no specialist workflow.');
  const v = await body(c, z.object({ fields: z.record(z.unknown()), rev: z.number().int().min(0) }));
  if (sp!.rev !== v.rev) fail(409, 'These details were changed by someone else since you opened them. Refresh and try again.');
  const parsed = FIELDS[sp!.kind].safeParse(v.fields);
  if (!parsed.success) { const i = parsed.error.issues[0]; fail(400, `${i.path.join('.') || 'Details'}: ${i.message}`); }
  const fields = parsed.data as Record<string, unknown>;
  if (fields.editionId && !(await c.env.DB.prepare('SELECT 1 FROM pub_editions WHERE id = ?').bind(fields.editionId).first())) fail(400, 'That edition wasn’t found in the Publishing Studio.');
  if (fields.readinessOwnerId) await checkPerson(c, String(fields.readinessOwnerId), 'readiness owner');
  noSecrets(Object.values(fields).filter(x => typeof x === 'string') as string[]);
  const changes = diff(sp!.fields as Row, fields as Row, Object.keys(fields));
  if (!Object.keys(changes).length) return c.json({ ok: true, rev: sp!.rev });
  await saveSpecialist(c, ca.id, sp!.kind, fields, sp!.checks, sp!.rev, `${sp!.kind} details edited`, changes);
  return c.json({ ok: true, rev: sp!.rev + 1 });
});

async function saveSpecialist(c: Context<AppEnv>, id: string, kind: string, fields: Record<string, unknown>, checks: Record<string, Check>, oldRev: number, what: string, changes: Record<string, [unknown, unknown]> = {}) {
  const db = c.env.DB, t = nowIso(), details = JSON.stringify({ fields, checks });
  const res = await db.batch([
    oldRev === 0
      ? db.prepare('INSERT INTO mc_specialist (campaign_id, kind, details, updated_by, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (campaign_id) DO UPDATE SET kind = excluded.kind, details = excluded.details, updated_by = excluded.updated_by, updated_at = excluded.updated_at, rev = mc_specialist.rev + 1')
        .bind(id, kind, details, c.get('member').id, t)
      : db.prepare('UPDATE mc_specialist SET kind = ?, details = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE campaign_id = ? AND rev = ?').bind(kind, details, c.get('member').id, t, id, oldRev),
    histStmt(c, 'campaign', id, what, changes),
  ]);
  if (oldRev !== 0 && !res[0].meta.changes) fail(409, 'These details were changed by someone else. Refresh and try again.');
}

mccReports.post('/campaigns/:id/specialist/check', async c => {
  const a = await access(c);
  const ca = await seeCampaign(c, a, c.req.param('id'));
  const sp = await loadSpecialist(c.env.DB, ca.id, String(ca.campaign_type ?? ''));
  if (!sp) fail(400, 'This campaign type has no specialist workflow.');
  const v = await body(c, z.object({ key: z.string(), done: z.boolean(), note: text(500) }));
  const def = SPECIALIST_CHECKS[sp!.kind].find(([k]) => k === v.key);
  if (!def) fail(400, 'Unknown check.');
  const [key, label, who] = def!;
  if (who === 'executive') needExec(a, `record “${label.toLowerCase()}”`);
  else if (!canEditCampaign(a, ca)) fail(403, 'You can’t edit this campaign.');
  noSecrets([v.note]);
  const checks = { ...sp!.checks };
  if (v.done) checks[key] = { by: a.m.id, byName: a.m.name, at: nowIso(), note: v.note };
  else { if (!checks[key]) return c.json({ ok: true }); delete checks[key]; }
  await saveSpecialist(c, ca.id, sp!.kind, sp!.fields, checks, sp!.rev, `${v.done ? 'Checked' : 'Unchecked'}: ${label}${v.note ? ` (${v.note})` : ''}`);
  if (who === 'executive') await audit(c, `${v.done ? 'Recorded' : 'Withdrew'} ${label.toLowerCase()}`, String(ca.name));
  return c.json({ ok: true });
});

/* ---------------- Workload ---------------- */

async function workload(c: Context<AppEnv>, a: Access, tasks: TaskOut[]) {
  const people = await marketingPeople(c);
  const { results: caps } = await c.env.DB.prepare('SELECT * FROM mc_capacity').all<Row>();
  const d = today(), week = addDays(d, 7);
  const rows = people.map(p => {
    const mine = tasks.filter(t => t.assigneeId === p.id);
    const hours = (list: TaskOut[]) => list.reduce((n, t) => n + Number(t.effortHours ?? 0), 0);
    const dueSoon = mine.filter(t => t.dueDate && String(t.dueDate) <= week);
    const cap = caps.find(x => x.member_id === p.id);
    const capacity = cap ? Number(cap.weekly_hours) : null;
    const weekHours = hours(dueSoon);
    return {
      id: p.id, name: p.name, open: mine.length, remainingHours: hours(mine), unestimated: mine.filter(t => t.effortHours == null).length,
      dueWeek: dueSoon.length, weekHours, overdue: mine.filter(t => t.overdue).length, blocked: mine.filter(t => t.state === 'Blocked').length,
      capacity, load: capacity ? Math.round((weekHours / capacity) * 100) : null, overloaded: capacity !== null && weekHours > capacity,
      tasks: mine.map(t => ({ title: t.title, detail: `${t.state}${t.dueDate ? ` · due ${t.dueDate}` : ''}${t.effortHours != null ? ` · ${t.effortHours} h` : ' · no estimate'}`, link: t.campaignId ? `campaign/${t.campaignId}` : 'my-work' })),
    };
  }).filter(r => r.open || r.capacity !== null);
  const unassigned = tasks.filter(t => !t.assigneeId).map(t => ({ title: String(t.title), detail: `${t.campaignName ?? t.brandPath ?? ''}${t.dueDate ? ` · due ${t.dueDate}` : ''}`, link: t.campaignId ? `campaign/${t.campaignId}` : 'my-work' }));
  return { people: rows, unassigned };
}

mccReports.get('/workload', async c => {
  const a = await access(c);
  const tasks = await loadTasks(c, a, "WHERE t.state NOT IN ('Done', 'Cancelled')");
  const campaigns = await loadCampaigns(c, a);
  const w = await workload(c, a, tasks);
  const byBrand = tops(a).map(b => {
    const set = new Set(descendantsOf(a, b.id));
    const list = tasks.filter(t => taskBrands(t, campaigns).some(id => set.has(id)));
    return { id: b.id, name: b.name, open: list.length, hours: list.reduce((n, t) => n + Number(t.effortHours ?? 0), 0), unestimated: list.filter(t => t.effortHours == null).length, overdue: list.filter(t => t.overdue).length };
  });
  return c.json({ ...w, byBrand, canEdit: isEditor(a) });
});

mccReports.put('/capacity/:memberId', async c => {
  const a = await access(c);
  needEditor(a);
  const id = c.req.param('memberId');
  await checkPerson(c, id, 'person');
  const v = await body(c, z.object({ weeklyHours: z.number().min(0).max(80).nullable() }));
  const db = c.env.DB;
  await db.batch([
    v.weeklyHours === null ? db.prepare('DELETE FROM mc_capacity WHERE member_id = ?').bind(id)
      : db.prepare('INSERT INTO mc_capacity (member_id, weekly_hours, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (member_id) DO UPDATE SET weekly_hours = excluded.weekly_hours, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
        .bind(id, v.weeklyHours, a.m.id, nowIso()),
    histStmt(c, 'capacity', id, v.weeklyHours === null ? 'Capacity cleared' : `Capacity set to ${v.weeklyHours} hours a week`),
  ]);
  return c.json({ ok: true });
});

const taskBrands = (t: TaskOut, campaigns: Campaign[]) => {
  const ca = t.campaignId ? campaigns.find(x => x.id === t.campaignId) : undefined;
  return ca ? ca.brandIds : t.brandId ? [String(t.brandId)] : [];
};

/* ---------------- Budget and spend ---------------- */

type Money = Record<string, number>; // currency → cents; currencies are never added together
const addTo = (m: Money, cur: string, cents: number) => { m[cur] = (m[cur] ?? 0) + cents; };

async function spendByCampaign(db: D1Database, until?: string, from?: string) {
  const { results } = await db.prepare(`SELECT campaign_id, currency, SUM(amount_cents + hst_cents) AS cents FROM expenses
    WHERE scope = 'marketing' AND state = 'Recorded' AND campaign_id IS NOT NULL ${from ? 'AND date >= ?1' : ''} ${until ? `AND date <= ?${from ? 2 : 1}` : ''} GROUP BY campaign_id, currency`)
    .bind(...[from, until].filter(Boolean)).all<Row>();
  const out = new Map<string, Money>();
  for (const r of results) { const m = out.get(String(r.campaign_id)) ?? {}; addTo(m, String(r.currency), Number(r.cents)); out.set(String(r.campaign_id), m); }
  return out;
}
/** Each campaign's share for a brand: its allocation percentage, or all of it to the primary brand when none is set. */
const shareFor = (ca: Campaign, brandSet: Set<string>) => {
  const links = (ca.allocations as Row[] | undefined) ?? [];
  const hasPct = links.some(l => l.allocation_pct != null);
  if (hasPct) return links.filter(l => brandSet.has(String(l.brand_id))).reduce((n, l) => n + Number(l.allocation_pct ?? 0), 0) / 100;
  return ca.primaryId && brandSet.has(ca.primaryId) ? 1 : 0;
};

async function budgetRows(c: Context<AppEnv>, a: Access, campaigns: Campaign[]) {
  const spend = await spendByCampaign(c.env.DB);
  return campaigns.filter(ca => ca.stage !== 'Archived' && (Number(ca.budget_cents) > 0 || spend.has(ca.id))).map(ca => {
    const actual = spend.get(ca.id) ?? {};
    const same = actual[ca.currency] ?? 0;
    return {
      id: ca.id, name: String(ca.name), stage: ca.stage, currency: ca.currency, budgetCents: Number(ca.budget_cents), approved: !!ca.approved_at,
      actual, varianceCents: ca.approved_at ? same - Number(ca.budget_cents) : null, otherCurrency: Object.keys(actual).filter(k => k !== ca.currency),
      brands: ca.brandIds.map(b => pathOf(a, b)), primary: ca.primaryId,
    };
  });
}

mccReports.get('/budget', async c => {
  const a = await access(c);
  const campaigns = await loadCampaigns(c, a);
  const rows = await budgetRows(c, a, campaigns);
  const spend = await spendByCampaign(c.env.DB);
  const totals = { approved: {} as Money, proposed: {} as Money, actual: {} as Money };
  for (const r of rows) {
    if (r.stage !== 'Cancelled') addTo(r.approved ? totals.approved : totals.proposed, r.currency, r.budgetCents);
    for (const [cur, n] of Object.entries(r.actual)) addTo(totals.actual, cur, n);
  }
  const byBrand = tops(a).map(b => {
    const set = new Set(descendantsOf(a, b.id));
    const approved: Money = {}, actual: Money = {};
    for (const ca of campaigns) {
      const share = shareFor(ca, set);
      if (!share) continue;
      if (ca.approved_at && ca.stage !== 'Cancelled') addTo(approved, ca.currency, Math.round(Number(ca.budget_cents) * share));
      for (const [cur, n] of Object.entries(spend.get(ca.id) ?? {})) addTo(actual, cur, Math.round(n * share));
    }
    return { id: b.id, name: b.name, approved, actual };
  });
  // Marketing expenses not tied to a campaign, by their brand name, so nothing is left out of the picture.
  const { results: loose } = await c.env.DB.prepare(`SELECT brand, currency, SUM(amount_cents + hst_cents) AS cents, COUNT(*) AS n FROM expenses
    WHERE scope = 'marketing' AND state = 'Recorded' AND campaign_id IS NULL GROUP BY brand, currency ORDER BY brand`).all<Row>();
  return c.json({ campaigns: rows, totals, byBrand, unlinked: loose.map(r => toApi(r)) });
});

mccReports.get('/budget.csv', async c => {
  const a = await access(c);
  const rows = await budgetRows(c, a, await loadCampaigns(c, a));
  const lines = [['Campaign', 'Stage', 'Brands', 'Currency', 'Budget incl. tax', 'Budget approved', 'Actual (same currency)', 'Variance', 'Actual in other currencies'].map(csvCell).join(',')];
  const amt = (n: number) => (n / 100).toFixed(2);
  for (const r of rows) lines.push([r.name, r.stage, r.brands.join('; '), r.currency, amt(r.budgetCents), r.approved ? 'Yes' : 'No', amt(r.actual[r.currency] ?? 0),
    r.varianceCents === null ? 'Not approved' : amt(r.varianceCents), r.otherCurrency.map(k => `${k} ${amt(r.actual[k])}`).join('; ')].map(x => csvCell(String(x))).join(','));
  await audit(c, 'Exported marketing budget', `${rows.length} campaigns`);
  return new Response(lines.join('\r\n'), { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="marketing-budget-${today()}.csv"` } });
});

/* ---------------- Brand health (shared by the dashboard, brand pages and reports) ---------------- */

type Deliv = Row & { id: string; stage: string; brand_id: string; scheduled_at: string; verified_at: string | null; campaign_id: string | null; content_id: string; title: string; platform: string; owner_id: string | null; required: number };
async function loadDelivs(c: Context<AppEnv>, a: Access) {
  const { results } = await c.env.DB.prepare(`SELECT d.id, d.stage, d.brand_id, d.scheduled_at, d.verified_at, d.due_date, d.required, d.owner_id, d.failure_reason, d.results, co.id AS content_id, co.title, co.campaign_id, ch.platform
    FROM mc_deliverables d JOIN mc_content co ON co.id = d.content_id JOIN mc_channels ch ON ch.id = d.channel_id`).all<Deliv>();
  return results.filter(d => a.visible(String(d.brand_id)));
}
type Health = { level: 'Red' | 'Amber' | 'Green' | 'Grey'; reasons: { reason: string; owner: string | null; next: string; link: string }[] };
type World = { a: Access; campaigns: Campaign[]; tasks: TaskOut[]; delivs: Deliv[]; people: Row[]; activeChannels: Map<string, number> };

async function world(c: Context<AppEnv>, a: Access): Promise<World> {
  const [campaigns, tasks, delivs, people] = await Promise.all([loadCampaigns(c, a), loadTasks(c, a, "WHERE t.state NOT IN ('Done', 'Cancelled')"), loadDelivs(c, a), marketingPeople(c)]);
  const { results: ch } = await c.env.DB.prepare("SELECT bc.brand_id, COUNT(*) AS n FROM mc_brand_channels bc JOIN mc_channels ch ON ch.id = bc.channel_id WHERE ch.status = 'Active' GROUP BY bc.brand_id").all<Row>();
  return { a, campaigns, tasks, delivs, people, activeChannels: new Map(ch.map(r => [String(r.brand_id), Number(r.n)])) };
}

/** Proposed defaults from the spec: red for a critical blocker, missed launch or overdue critical task; amber for other overdue work,
 * a missing owner or no verified activity; grey when not yet assessed or not launched; green otherwise. */
function health(w: World, brandId: string): Health {
  const { a } = w, d = today(), b = a.byId.get(brandId)!, set = new Set(descendantsOf(a, brandId));
  const reasons: Health['reasons'] = [];
  const brandOwner = nameOf(w.people, b.owner_id);
  if (b.status === 'Paused' || b.status === 'Archived') return { level: 'Grey', reasons: [{ reason: `${b.status}`, owner: brandOwner, next: 'None while paused', link: `mc-brand/${b.id}` }] };
  const tasks = w.tasks.filter(t => taskBrands(t, w.campaigns).some(id => set.has(id)));
  let red = false, amber = false;
  for (const id of set) {
    const x = a.byId.get(id);
    if (x && (x.status === 'Planned' || x.status === 'In development') && x.launch_date && String(x.launch_date) < d) {
      red = true; reasons.push({ reason: `Missed launch date (${x.launch_date}): ${pathOf(a, id)}`, owner: nameOf(w.people, x.owner_id) ?? brandOwner, next: 'Launch it or set a new date', link: 'mc-launches' });
    }
  }
  for (const t of tasks) {
    if (t.priority === 'Critical' && (t.overdue || t.state === 'Blocked')) { red = true; reasons.push({ reason: `Critical task ${t.state === 'Blocked' ? 'blocked' : 'overdue'}: ${t.title}`, owner: t.assigneeName, next: t.state === 'Blocked' ? String(t.blockedReason || 'Clear the blocker') : 'Finish or reassign', link: t.campaignId ? `campaign/${t.campaignId}` : 'my-work' }); }
  }
  const overdue = tasks.filter(t => t.overdue && t.priority !== 'Critical');
  if (overdue.length) { amber = true; reasons.push({ reason: `${overdue.length} overdue task${overdue.length === 1 ? '' : 's'}`, owner: [...new Set(overdue.map(t => t.assigneeName).filter(Boolean))].join(', ') || null, next: 'Update, reassign or reschedule', link: 'mc-workload' }); }
  const failed = w.delivs.filter(x => set.has(String(x.brand_id)) && x.stage === 'Failed');
  if (failed.length) { amber = true; reasons.push({ reason: `${failed.length} failed publication${failed.length === 1 ? '' : 's'}`, owner: null, next: 'Correct, reapprove and retry', link: `mc-content/${failed[0].content_id}` }); }
  if (!b.owner_id) { amber = true; reasons.push({ reason: 'No accountable owner', owner: null, next: 'Name an owner', link: `mc-brand/${b.id}` }); }
  if (b.status !== 'Active') {
    if (!red && !amber) return { level: 'Grey', reasons: [{ reason: `${b.status}: not assessed before launch`, owner: brandOwner, next: 'Launch tracker', link: 'mc-launches' }] };
  }
  const channels = [...set].reduce((n, id) => n + (w.activeChannels.get(id) ?? 0), 0);
  const since = addDays(d, -30);
  const recent = w.delivs.filter(x => set.has(String(x.brand_id)) && x.verified_at && String(x.verified_at).slice(0, 10) >= since);
  const anyData = w.delivs.some(x => set.has(String(x.brand_id)) && x.verified_at) || w.campaigns.some(ca => ca.brandIds.some(id => set.has(id)));
  if (b.status === 'Active' && channels > 0 && !recent.length && anyData) { amber = true; reasons.push({ reason: 'No verified publication in the last 30 days', owner: brandOwner, next: 'Check the cadence and the content calendar', link: 'mc-calendar' }); }
  if (red) return { level: 'Red', reasons };
  if (amber) return { level: 'Amber', reasons };
  if (!anyData) return { level: 'Grey', reasons: [{ reason: 'Not enough data yet (no campaigns or verified publications)', owner: brandOwner, next: 'Plan a campaign', link: 'campaigns' }] };
  return { level: 'Green', reasons: [] };
}

function nextMilestone(w: World, set: Set<string>) {
  const d = today(), items: { date: string; title: string; link: string }[] = [];
  for (const ca of w.campaigns) if (ca.brandIds.some(id => set.has(id)) && !['Completed', 'Cancelled', 'Archived'].includes(ca.stage)) {
    if (ca.start_date && String(ca.start_date) >= d) items.push({ date: String(ca.start_date), title: `${ca.name} starts`, link: `campaign/${ca.id}` });
    if (ca.end_date && String(ca.end_date) >= d) items.push({ date: String(ca.end_date), title: `${ca.name} ends`, link: `campaign/${ca.id}` });
  }
  for (const x of w.delivs) if (set.has(String(x.brand_id)) && x.stage === 'Scheduled' && String(x.scheduled_at).slice(0, 10) >= d) items.push({ date: String(x.scheduled_at).slice(0, 10), title: `${x.title} · ${x.platform}`, link: `mc-content/${x.content_id}` });
  for (const id of set) { const b = w.a.byId.get(id); if (b && (b.status === 'Planned' || b.status === 'In development') && b.launch_date && String(b.launch_date) >= d) items.push({ date: String(b.launch_date), title: `${b.name} launch`, link: 'mc-launches' }); }
  items.sort((x, y) => x.date.localeCompare(y.date));
  return items[0] ?? null;
}
function lastVerified(w: World, set: Set<string>) {
  const v = w.delivs.filter(x => set.has(String(x.brand_id)) && x.verified_at).map(x => String(x.verified_at)).sort().pop();
  return v ?? null;
}

/* ---------------- Executive dashboard ---------------- */

mccReports.get('/dashboard', async c => {
  const a = await access(c);
  const brand = c.req.query('brand') || '', owner = c.req.query('owner') || '';
  if (brand) seeBrand(a, brand);
  const w = await world(c, a);
  const d = today(), month = addDays(d, 30), week = addDays(d, 7);
  const set = brand ? new Set(descendantsOf(a, brand)) : null;
  const inBrand = (ids: string[]) => !set || ids.some(id => set.has(id));
  const campaigns = w.campaigns.filter(ca => inBrand(ca.brandIds) && (!owner || ca.owner_id === owner));
  const tasks = w.tasks.filter(t => inBrand(taskBrands(t, w.campaigns)) && (!owner || t.assigneeId === owner));
  const delivs = w.delivs.filter(x => (!set || set.has(String(x.brand_id))) && (!owner || x.owner_id === owner));
  const cItem = (ca: Campaign, detail = ''): Item => ({ title: String(ca.name), detail: detail || `${ca.stage} · ${ca.owner_name ?? ''}`, link: `campaign/${ca.id}` });
  const tItem = (t: TaskOut): Item => ({ title: String(t.title), detail: `${t.assigneeName ?? 'Not assigned'} · due ${t.dueDate} · ${t.campaignName ?? t.brandPath}`, link: t.campaignId ? `campaign/${t.campaignId}` : 'my-work' });

  const active = campaigns.filter(ca => ['Approved', 'In progress', 'Blocked'].includes(ca.stage));
  const overdue = tasks.filter(t => t.overdue);
  // Approvals waiting for this person.
  const s = await loadSettings(c.env.DB);
  const { results: pend } = await c.env.DB.prepare("SELECT * FROM mc_approvals WHERE decision = 'Pending' ORDER BY requested_at").all<Row>();
  const mine: Item[] = [];
  for (const ap of pend) { const ctx = await approvalContext(c, a, ap); if (ctx && canDecide(a, ap, ctx.ctx, s)) mine.push({ title: `${ap.kind}: ${ctx.title}`, detail: `Requested ${String(ap.requested_at).slice(0, 10)}`, link: 'approvals' }); }
  const { results: launchesPending } = await c.env.DB.prepare('SELECT brand_id FROM mc_launches WHERE ready_at IS NOT NULL AND approved_at IS NULL').all<Row>();
  if (a.role === 'Executive') for (const l of launchesPending) if (a.visible(String(l.brand_id)) && (!set || set.has(String(l.brand_id)))) mine.push({ title: `Brand launch: ${pathOf(a, String(l.brand_id))}`, detail: 'Submitted as ready', link: 'mc-launches' });
  const launches: Item[] = [
    ...campaigns.filter(ca => ca.start_date && String(ca.start_date) >= d && String(ca.start_date) <= month && !['Cancelled', 'Archived', 'Completed'].includes(ca.stage)).map(ca => cItem(ca, `Starts ${ca.start_date} · ${ca.stage}`)),
    ...a.brands.filter(b => a.visible(b.id) && (!set || set.has(b.id)) && (b.status === 'Planned' || b.status === 'In development') && b.launch_date && String(b.launch_date) >= d && String(b.launch_date) <= month)
      .map(b => ({ title: `${pathOf(a, b.id)} (brand launch)`, detail: `Planned ${b.launch_date}`, link: 'mc-launches' })),
  ];
  const scheduled = delivs.filter(x => x.stage === 'Scheduled' && String(x.scheduled_at).slice(0, 10) >= d && String(x.scheduled_at).slice(0, 10) <= week);
  // Spend against approved budget, per currency, for approved campaigns that aren't cancelled.
  const spend = await spendByCampaign(c.env.DB);
  const approved: Money = {}, actual: Money = {};
  const budgeted = campaigns.filter(ca => ca.approved_at && ca.stage !== 'Cancelled');
  for (const ca of budgeted) { addTo(approved, ca.currency, Number(ca.budget_cents)); for (const [cur, n] of Object.entries(spend.get(ca.id) ?? {})) addTo(actual, cur, n); }

  const kpis = new Map<string, Awaited<ReturnType<typeof headlineKpi>>>();
  for (const b of tops(a)) kpis.set(b.id, await headlineKpi(c.env.DB, 'brand', b.id, d));
  const brandRows = tops(a).filter(b => !set || set.has(b.id) || descendantsOf(a, b.id).includes(brand)).map(b => {
    const bs = new Set(descendantsOf(a, b.id));
    const h = health(w, b.id);
    return {
      id: b.id, name: b.name, status: b.status, owner: nameOf(w.people, b.owner_id), objective: b.objectives || null,
      nextMilestone: nextMilestone(w, bs), lastVerified: lastVerified(w, bs),
      overdue: w.tasks.filter(t => t.overdue && taskBrands(t, w.campaigns).some(id => bs.has(id))).length,
      kpi: kpis.get(b.id) ?? null, // the approved target and recorded results; null (unavailable, never zero) without them
      health: h,
    };
  });
  const pipeline = ['Draft', 'Proposed', 'Approved', 'In progress', 'Blocked', 'Completed', 'Cancelled'].map(st => ({ stage: st, items: campaigns.filter(ca => ca.stage === st).map(ca => cItem(ca)) }));
  const exceptions = [
    ...brandRows.flatMap(r => r.health.reasons.filter(() => r.health.level === 'Red' || r.health.level === 'Amber').map(x => ({ level: r.health.level, brand: r.name, ...x }))),
    ...delivs.filter(x => x.stage === 'Failed').map(x => ({ level: 'Amber', brand: pathOf(a, String(x.brand_id)), reason: `Failed: ${x.title} · ${x.platform}`, owner: nameOf(w.people, x.owner_id), next: String(x.failure_reason ?? ''), link: `mc-content/${x.content_id}` })),
    ...campaigns.filter(ca => ca.stage === 'Blocked').map(ca => ({ level: 'Amber', brand: ca.brandIds.map(id => pathOf(a, id)).join('; '), reason: `Campaign blocked: ${ca.name}`, owner: String(ca.owner_name ?? ''), next: String(ca.blocked_reason ?? ''), link: `campaign/${ca.id}` })),
  ];
  const { results: decided } = await c.env.DB.prepare(`SELECT ap.*, m.name AS decided_by_name FROM mc_approvals ap LEFT JOIN members m ON m.id = ap.decided_by
    WHERE ap.decision IN ('Approved', 'Changes requested', 'Rejected') ORDER BY ap.decided_at DESC LIMIT 40`).all<Row>();
  const decisions: Item[] = [];
  for (const ap of decided) {
    if (decisions.length >= 10) break;
    const ctx = await approvalContext(c, a, ap);
    if (ctx) decisions.push({ title: `${ap.decision}: ${ctx.title}`, detail: `${ap.kind} · ${ap.decided_by_name ?? ''} · ${String(ap.decided_at).slice(0, 10)}`, link: ctx.link });
  }
  const wl = await workload(c, a, tasks);
  return c.json({
    refreshedAt: nowIso(),
    tiles: {
      active: active.map(ca => cItem(ca)), overdue: overdue.map(tItem), approvals: mine, launches,
      scheduled: scheduled.map(x => ({ title: `${x.title} · ${x.platform}`, detail: `${String(x.scheduled_at).replace('T', ' ')} · ${pathOf(a, String(x.brand_id))}`, link: `mc-content/${x.content_id}` })),
      spend: { approved, actual, campaigns: budgeted.map(ca => cItem(ca, `${(Number(ca.budget_cents) / 100).toFixed(2)} ${ca.currency} approved`)) },
    },
    brands: brandRows, pipeline, exceptions, decisions, workload: wl,
    quiet: brandRows.filter(r => r.status === 'Active' && !r.lastVerified).map(r => r.name),
    calendar: [...scheduled.map(x => ({ date: String(x.scheduled_at).slice(0, 10), title: `${x.title} · ${x.platform}`, link: `mc-content/${x.content_id}` })),
      ...tasks.filter(t => t.dueDate && String(t.dueDate) >= d && String(t.dueDate) <= week).map(t => ({ date: String(t.dueDate), title: `Due: ${t.title}`, link: t.campaignId ? `campaign/${t.campaignId}` : 'my-work' }))]
      .sort((x, y) => x.date.localeCompare(y.date)),
  });
});

/* ---------------- Brand work summary (brand dashboard) ---------------- */

mccReports.get('/brands/:id/work', async c => {
  const a = await access(c);
  const b = seeBrand(a, c.req.param('id'));
  const w = await world(c, a);
  const set = new Set(descendantsOf(a, b.id)), d = today();
  const campaigns = w.campaigns.filter(ca => ca.brandIds.some(id => set.has(id)));
  const tasks = w.tasks.filter(t => taskBrands(t, w.campaigns).some(id => set.has(id)));
  const spend = await spendByCampaign(c.env.DB);
  const approved: Money = {}, actual: Money = {};
  for (const ca of campaigns) {
    const share = shareFor(ca, set);
    if (ca.approved_at && ca.stage !== 'Cancelled') addTo(approved, ca.currency, Math.round(Number(ca.budget_cents) * share));
    for (const [cur, n] of Object.entries(spend.get(ca.id) ?? {})) addTo(actual, cur, Math.round(n * share));
  }
  const assets = await loadAssets(c, a, [...set, ...descendantsOfUp(a, b.id)]);
  const { results: pend } = await c.env.DB.prepare("SELECT target_id FROM mc_approvals WHERE decision = 'Pending'").all<Row>();
  const pendIds = new Set(pend.map(p => String(p.target_id)));
  return c.json({
    health: health(w, b.id), nextMilestone: nextMilestone(w, set), lastVerified: lastVerified(w, set),
    campaigns: campaigns.filter(ca => ca.stage !== 'Archived').map(ca => ({ id: ca.id, name: ca.name, stage: ca.stage, startDate: ca.start_date, endDate: ca.end_date, owner: ca.owner_name, shared: ca.brandIds.some(id => !set.has(id)) })),
    tasks: tasks.slice(0, 50).map(t => ({ id: t.id, title: t.title, state: t.state, dueDate: t.dueDate, overdue: t.overdue, assignee: t.assigneeName, link: t.campaignId ? `campaign/${t.campaignId}` : 'my-work' })), openTasks: tasks.length,
    upcoming: w.delivs.filter(x => set.has(String(x.brand_id)) && x.stage === 'Scheduled' && String(x.scheduled_at).slice(0, 10) >= d).map(x => ({ title: `${x.title} · ${x.platform}`, at: x.scheduled_at, link: `mc-content/${x.content_id}` })).slice(0, 20),
    approvalsPending: [...pendIds].filter(id => campaigns.some(ca => ca.id === id) || w.delivs.some(x => x.id === id && set.has(String(x.brand_id)))).length,
    assets: assets.filter(s => s.status !== 'Archived').map(s => ({ id: s.id, title: s.title, type: s.asset_type, status: s.status, inherited: !s.brandIds.some(id => set.has(id)) })),
    budget: { approved, actual }, launch: b.status === 'Planned' || b.status === 'In development' ? await launchProblems(c, b) : null,
  });
});

/* ---------------- Monthly reports ---------------- */

const periodRe = /^\d{4}-(0[1-9]|1[0-2])$/;
const periodEnd = (p: string) => { const [y, m] = p.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const priorPeriod = (p: string) => { const [y, m] = p.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };

/** Everything a monthly report shows, worked out from live records. Restricted (property) records are always left out. */
export async function buildSnapshot(c: Context<AppEnv>, full: Access, period: string) {
  const a: Access = { ...full, visible: id => full.byId.has(id) && !full.isRestricted(id) };
  const from = `${period}-01`, to = periodEnd(period), db = c.env.DB;
  const w = await world(c, a);
  const { results: doneRows } = await db.prepare("SELECT id, due_date, completed_at, campaign_id, brand_id FROM mc_tasks WHERE state = 'Done' AND substr(completed_at, 1, 10) BETWEEN ? AND ?").bind(from, to).all<Row>();
  const spendPeriod = await spendByCampaign(db, to, from), spendToDate = await spendByCampaign(db, to);
  const overlaps = (ca: Campaign) => !!ca.approved_at && String(ca.approved_at).slice(0, 10) <= to && (!ca.start_date || String(ca.start_date) <= to) && (!ca.end_date || String(ca.end_date) >= from);
  const verified = w.delivs.filter(x => x.verified_at && String(x.verified_at).slice(0, 10) >= from && String(x.verified_at).slice(0, 10) <= to);
  const campBrands = (id: unknown) => w.campaigns.find(ca => ca.id === id)?.brandIds ?? [];
  const kpis = new Map<string, Awaited<ReturnType<typeof headlineKpi>>>();
  for (const b of tops(a)) kpis.set(b.id, await headlineKpi(db, 'brand', b.id, to, from));
  const scorecard = tops(a).map(b => {
    const set = new Set(descendantsOf(a, b.id));
    const cs = w.campaigns.filter(ca => ca.brandIds.some(id => set.has(id)));
    const done = doneRows.filter(t => (t.campaign_id ? campBrands(t.campaign_id) : t.brand_id ? [String(t.brand_id)] : []).some(id => set.has(id)));
    const withDue = done.filter(t => t.due_date);
    const spent: Money = {};
    for (const ca of cs) { const share = shareFor(ca, set); for (const [cur, n] of Object.entries(spendPeriod.get(ca.id) ?? {})) addTo(spent, cur, Math.round(n * share)); }
    return {
      id: b.id, name: b.name, status: b.status, health: health(w, b.id).level,
      activeCampaigns: cs.filter(overlaps).length, completed: cs.filter(ca => ca.stage === 'Completed' && String(ca.closed_at ?? '').slice(0, 10) >= from && String(ca.closed_at ?? '').slice(0, 10) <= to).length,
      verifiedPublications: verified.filter(x => set.has(String(x.brand_id))).length, tasksDone: done.length,
      onTimePct: withDue.length ? Math.round((withDue.filter(t => String(t.completed_at).slice(0, 10) <= String(t.due_date)).length / withDue.length) * 100) : null,
      overdueNow: w.tasks.filter(t => t.overdue && taskBrands(t, w.campaigns).some(id => set.has(id))).length,
      spend: spent, kpi: kpis.get(b.id) ?? null,
    };
  });
  const completed = w.campaigns.filter(ca => ca.stage === 'Completed' && String(ca.closed_at ?? '').slice(0, 10) >= from && String(ca.closed_at ?? '').slice(0, 10) <= to)
    .map(ca => ({ name: ca.name, brands: ca.brandIds.map(id => pathOf(a, id)), metric: ca.metric || null, target: ca.target || null, actual: ca.actual_results || null, lessons: ca.lessons || null, link: `campaign/${ca.id}` }));
  const delayed = w.campaigns.filter(ca => !['Completed', 'Cancelled', 'Archived', 'Draft'].includes(ca.stage) && ((ca.end_date && String(ca.end_date) <= to) || ca.stage === 'Blocked'))
    .map(ca => ({ name: ca.name, stage: ca.stage, endDate: ca.end_date || null, reason: ca.stage === 'Blocked' ? ca.blocked_reason : `Past its end date with ${w.tasks.filter(t => t.campaignId === ca.id).length} open tasks`, link: `campaign/${ca.id}` }));
  const platforms = [...new Set(verified.map(x => x.platform))].sort().map(p => ({ platform: p, verified: verified.filter(x => x.platform === p).length, withResults: verified.filter(x => x.platform === p && x.results).length }));
  const budget = w.campaigns.filter(overlaps).filter(ca => ca.stage !== 'Cancelled').map(ca => {
    const act = spendToDate.get(ca.id) ?? {};
    return { name: ca.name, currency: ca.currency, budgetCents: Number(ca.budget_cents), actualCents: act[ca.currency] ?? 0, varianceCents: (act[ca.currency] ?? 0) - Number(ca.budget_cents), other: Object.keys(act).filter(k => k !== ca.currency).map(k => `${k} ${(act[k] / 100).toFixed(2)}`), link: `campaign/${ca.id}` };
  });
  const risks = tops(a).flatMap(b => { const h = health(w, b.id); return h.level === 'Red' || h.level === 'Amber' ? h.reasons.map(r => ({ brand: b.name, level: h.level, ...r })) : []; });
  const { results: pend } = await db.prepare("SELECT * FROM mc_approvals WHERE decision = 'Pending'").all<Row>();
  const decisions = [];
  for (const ap of pend) { const ctx = await approvalContext(c, a, ap); if (ctx) decisions.push({ title: `${ap.kind}: ${ctx.title}`, since: String(ap.requested_at).slice(0, 10) }); }
  const totals = {
    activeCampaigns: w.campaigns.filter(overlaps).length, completed: completed.length, delayed: delayed.length, verifiedPublications: verified.length,
    tasksDone: doneRows.filter(t => (t.campaign_id ? campBrands(t.campaign_id) : t.brand_id ? [String(t.brand_id)] : ['']).every(id => !id || a.visible(id))).length,
    overdueNow: w.tasks.filter(t => t.overdue).length, pendingApprovals: decisions.length,
  };
  // Every approved objective that overlaps the month, with the results recorded within the month.
  const { results: objs } = await db.prepare("SELECT * FROM mc_objectives WHERE status = 'Approved' AND period_start <= ? AND period_end >= ? ORDER BY entity_type, metric").bind(to, from).all<Row>();
  const objectives = [];
  for (const o of objs) {
    const label = o.entity_type === 'brand' ? (a.visible(String(o.entity_id)) ? pathOf(a, String(o.entity_id)) : '') : (w.campaigns.find(ca => ca.id === o.entity_id)?.name ?? '');
    if (label) objectives.push({ label, entityType: o.entity_type, ...(await kpiOut(db, o, from, to)) });
  }
  return { period, from, to, generatedAt: nowIso(), excludesRestricted: true, totals, scorecard, objectives, completed, delayed, platforms, budget, risks, decisionsRequired: decisions };
}

type Report = Row & { id: string; period: string; status: string; rev: number; snapshot: string };
async function seeReport(c: Context<AppEnv>, id: string) {
  const r = await c.env.DB.prepare(`SELECT r.*, s.name AS submitted_by_name, d.name AS decided_by_name FROM mc_reports r LEFT JOIN members s ON s.id = r.submitted_by LEFT JOIN members d ON d.id = r.decided_by WHERE r.id = ?`).bind(id).first<Report>();
  if (!r) fail(404, 'Report not found.');
  return r!;
}
const reportOut = (r: Report) => ({ ...toApi<Row>(r), snapshot: json<Row>(r.snapshot, {}) });

mccReports.get('/reports', async c => {
  await access(c);
  const { results } = await c.env.DB.prepare('SELECT id, number, period, status, generated_at, submitted_at, decided_at FROM mc_reports ORDER BY period DESC').all<Row>();
  return c.json({ reports: results.map(r => toApi(r)) });
});

mccReports.post('/reports', async c => {
  const a = await access(c);
  needEditor(a);
  const v = await body(c, z.object({ period: z.string().regex(periodRe, 'must be a month like 2026-11') }));
  if (v.period > today().slice(0, 7)) fail(400, 'That month hasn’t started yet.');
  if (await c.env.DB.prepare('SELECT 1 FROM mc_reports WHERE period = ?').bind(v.period).first()) fail(409, 'There is already a report for that month.');
  const snap = await buildSnapshot(c, a, v.period), id = newId(), t = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO mc_reports (id, period, snapshot, generated_at, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, v.period, JSON.stringify(snap), t, a.m.id, t, a.m.id, t),
    histStmt(c, 'report', id, `Report for ${v.period} started`),
  ]);
  return c.json({ id }, 201);
});

mccReports.get('/reports/:id', async c => {
  const a = await access(c);
  const r = await seeReport(c, c.req.param('id'));
  const prior = await c.env.DB.prepare('SELECT period, status, snapshot FROM mc_reports WHERE period = ?').bind(priorPeriod(r.period)).first<Row>();
  return c.json({ report: reportOut(r), prior: prior ? { period: prior.period, status: prior.status, totals: json<Row>(prior.snapshot, {}).totals ?? null } : null,
    history: await historyFor(c, 'report', r.id), canEdit: isEditor(a) && ['Draft', 'Returned'].includes(r.status), isExecutive: a.role === 'Executive' });
});

mccReports.put('/reports/:id', async c => {
  const a = await access(c);
  needEditor(a);
  const r = await seeReport(c, c.req.param('id'));
  if (!['Draft', 'Returned'].includes(r.status)) fail(409, `This report is ${r.status.toLowerCase()} and can’t be changed.`);
  const v = await body(c, z.object({ summary: text(6000), risks: text(4000), decisions: text(4000), nextPlan: text(6000), rev }));
  if (r.rev !== v.rev) fail(409, 'This report was changed by someone else since you opened it. Refresh and try again.');
  noSecrets([v.summary, v.risks, v.decisions, v.nextPlan]);
  const after: Row = { summary: v.summary, risks: v.risks, decisions: v.decisions, next_plan: v.nextPlan };
  const changes = diff(r, after, Object.keys(after));
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE mc_reports SET summary = ?, risks = ?, decisions = ?, next_plan = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?').bind(v.summary, v.risks, v.decisions, v.nextPlan, a.m.id, nowIso(), r.id, v.rev),
    ...(Object.keys(changes).length ? [histStmt(c, 'report', r.id, 'Commentary edited', Object.fromEntries(Object.keys(changes).map(k => [k, ['…', 'edited']])))] : []),
  ]);
  return c.json({ ok: true, rev: v.rev + 1 });
});

mccReports.post('/reports/:id/:action', async c => {
  const a = await access(c);
  const r = await seeReport(c, c.req.param('id'));
  const action = c.req.param('action'), db = c.env.DB, t = nowIso();
  if (action === 'refresh') {
    needEditor(a);
    if (!['Draft', 'Returned'].includes(r.status)) fail(409, `This report is ${r.status.toLowerCase()}; its figures are frozen.`);
    const snap = await buildSnapshot(c, a, r.period);
    await db.batch([db.prepare('UPDATE mc_reports SET snapshot = ?, generated_at = ?, rev = rev + 1 WHERE id = ?').bind(JSON.stringify(snap), t, r.id), histStmt(c, 'report', r.id, 'Figures refreshed')]);
  } else if (action === 'submit') {
    needEditor(a);
    if (!['Draft', 'Returned'].includes(r.status)) fail(409, `This report is already ${r.status.toLowerCase()}.`);
    if (!String(r.summary).trim() || !String(r.next_plan).trim()) fail(400, 'Write the executive summary and the next-month plan before submitting.');
    if (r.period >= today().slice(0, 7)) fail(400, 'Submit the report once the month has ended.');
    // Figures are refreshed one last time, then frozen.
    const snap = await buildSnapshot(c, a, r.period);
    const execs = (await marketingPeople(c)).filter(p => p.role === 'Owner').map(p => p.id);
    await db.batch([
      db.prepare("UPDATE mc_reports SET snapshot = ?, generated_at = ?, status = 'Submitted', submitted_by = ?, submitted_at = ?, rev = rev + 1 WHERE id = ?").bind(JSON.stringify(snap), t, a.m.id, t, r.id),
      histStmt(c, 'report', r.id, 'Submitted for approval; figures frozen'),
      ...execs.flatMap(id => notice(c, id, 'Monthly report to approve', `Marketing report ${r.period}`, 'Submitted', `mc-report/${r.id}`, `report-submitted:${r.id}:${t}`)),
    ]);
  } else if (action === 'decide') {
    needExec(a, 'approve the monthly report');
    if (r.status !== 'Submitted') fail(409, 'This report isn’t waiting for a decision.');
    const v = await body(c, z.object({ decision: z.enum(['Approved', 'Returned']), comment: text(2000) }));
    if (v.decision === 'Returned' && !v.comment) fail(400, 'Say what needs to change.');
    await db.batch([
      db.prepare('UPDATE mc_reports SET status = ?, decided_by = ?, decided_at = ?, decision_comment = ?, rev = rev + 1 WHERE id = ?').bind(v.decision, a.m.id, t, v.comment, r.id),
      histStmt(c, 'report', r.id, `${v.decision}${v.comment ? `: ${v.comment}` : ''}`),
      ...notice(c, r.submitted_by, `Monthly report ${v.decision.toLowerCase()}`, `Marketing report ${r.period}`, v.comment, `mc-report/${r.id}`, `report-decided:${r.id}:${t}`),
    ]);
    await audit(c, `${v.decision} monthly marketing report`, r.period);
  } else fail(404, 'Unknown action.');
  return c.json({ ok: true });
});

mccReports.get('/reports/:id/csv', async c => {
  await access(c);
  const r = await seeReport(c, c.req.param('id'));
  const s = json<Row>(r.snapshot, {}) as { scorecard?: Row[]; completed?: Row[]; delayed?: Row[]; budget?: Row[]; platforms?: Row[]; totals?: Row };
  const row = (cells: unknown[]) => cells.map(x => csvCell(x == null ? 'Unavailable' : String(x))).join(',');
  const money = (m: unknown) => Object.entries((m ?? {}) as Money).map(([k, n]) => `${k} ${(n / 100).toFixed(2)}`).join('; ') || 'None recorded';
  const out = [row([`Marketing report ${r.period}`, r.status, `Generated ${String(r.generated_at).slice(0, 16)}`]), '',
    row(['Brand', 'Status', 'Health', 'Active campaigns', 'Completed', 'Verified publications', 'Tasks done', 'On-time %', 'Overdue now', 'Spend in month', 'KPI', 'Result', 'Target']),
    ...(s.scorecard ?? []).map(b => { const k = b.kpi as Row | null; return row([b.name, b.status, b.health, b.activeCampaigns, b.completed, b.verifiedPublications, b.tasksDone, b.onTimePct, b.overdueNow, money(b.spend), k?.metric ?? 'No approved target', k?.actual, k?.target]); }), '',
    row(['Objective', 'For', 'Result in month', 'Target', 'Unit', 'Source']), ...((s as { objectives?: Row[] }).objectives ?? []).map(o => row([o.metric, o.label, o.actual, o.target, o.unit, o.source])), '',
    row(['Completed campaign', 'Metric', 'Target', 'Actual']), ...(s.completed ?? []).map(x => row([x.name, x.metric, x.target, x.actual])), '',
    row(['Delayed campaign', 'Stage', 'End date', 'Reason']), ...(s.delayed ?? []).map(x => row([x.name, x.stage, x.endDate, x.reason])), '',
    row(['Channel', 'Verified publications', 'With results recorded']), ...(s.platforms ?? []).map(x => row([x.platform, x.verified, x.withResults])), '',
    row(['Campaign budget', 'Currency', 'Budget', 'Actual to date', 'Variance', 'Other currencies']),
    ...(s.budget ?? []).map(x => row([x.name, x.currency, (Number(x.budgetCents) / 100).toFixed(2), (Number(x.actualCents) / 100).toFixed(2), (Number(x.varianceCents) / 100).toFixed(2), (x.other as string[]).join('; ')]))];
  await audit(c, 'Exported monthly marketing report', r.period);
  return new Response(out.join('\r\n'), { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="marketing-report-${r.period}.csv"` } });
});

/* ---------------- Attention Centre additions ---------------- */

/** Phase 3 alerts for managers: assets with rights expiring, launches waiting, overloaded staff and reports to approve. */
export async function mccAlerts3(c: Context<AppEnv>) {
  const a = await access(c);
  const out: { key: string; kind: string; title: string; detail: string; date: string; link: string }[] = [];
  if (!isEditor(a)) return out;
  const d = today();
  for (const s of await loadAssets(c, a, undefined, "WHERE s.status = 'Approved' AND s.expires_on <> '' AND s.expires_on <= ?", [addDays(d, 30)]))
    out.push({ key: `mc-asset-expiry:${s.id}:${s.expires_on}`, kind: String(s.expires_on) < d ? 'Asset rights expired' : 'Asset rights expiring', title: s.title, detail: `${s.asset_type} · ${s.expires_on}`, date: String(s.expires_on), link: 'mc-assets' });
  if (a.role === 'Executive') {
    const { results } = await c.env.DB.prepare('SELECT brand_id, ready_at FROM mc_launches WHERE ready_at IS NOT NULL AND approved_at IS NULL').all<Row>();
    for (const l of results) if (a.visible(String(l.brand_id))) out.push({ key: `mc-launch:${l.brand_id}:${l.ready_at}`, kind: 'Brand launch to approve', title: pathOf(a, String(l.brand_id)), detail: 'Launch checklist submitted', date: String(l.ready_at).slice(0, 10), link: 'mc-launches' });
    const { results: reps } = await c.env.DB.prepare("SELECT id, period, submitted_at FROM mc_reports WHERE status = 'Submitted'").all<Row>();
    for (const r of reps) out.push({ key: `mc-report:${r.id}`, kind: 'Monthly report to approve', title: `Marketing report ${r.period}`, detail: 'Submitted', date: String(r.submitted_at).slice(0, 10), link: `mc-report/${r.id}` });
  }
  const w = await workload(c, a, await loadTasks(c, a, "WHERE t.state NOT IN ('Done', 'Cancelled')"));
  for (const p of w.people) if (p.overloaded) out.push({ key: `mc-overload:${p.id}:${d}`, kind: 'Workload over capacity', title: String(p.name), detail: `${p.weekHours} h due this week against ${p.capacity} h`, date: d, link: 'mc-workload' });
  return out;
}
