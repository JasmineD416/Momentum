import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';
import { parseCsv } from '../../shared/csv';
import {
  MC_BRAND_STATUSES, MC_CATEGORIES, MC_CHANNEL_STATUSES, MC_LINK_RELATIONS, MC_PLATFORMS, MC_PRIORITIES, MC_ROLES, LAUNCH_ITEMS, MC_SOCIALPILOT,
  brandSlug, type McRole,
} from '../../shared/mcc';
import type { AppEnv, Member } from '../env';
import { hasDivision, isAdmin, isOwner, requireDivision } from '../policy';
import { audit, body, csvCell, fail, newId, nowIso, optDate, rev, text, toApi } from '../util';
import { readXlsx } from '../xlsx';

/**
 * Marketing Command Centre, Phase 1: the brand registry and hierarchy, channels and the channel matrix, marketing roles,
 * change history, search, export and checked channel imports. Everything here needs the Marketing division.
 * Brands marked restricted (the property portfolio), and everything below them, are seen only by the executive and
 * Properties staff — in lists, search, export and imports alike.
 */
export const mcc = new Hono<AppEnv>();

export type Row = Record<string, unknown>;
export type Brand = {
  id: string; parent_id: string | null; name: string; slug: string; category: string; status: string; priority: string;
  restricted: number; legacy_brand: string; sort: number; archived_at: string | null; rev: number; [k: string]: unknown;
};

/* ---------------- Access ---------------- */

export type Access = {
  m: Member; role: McRole; seeRestricted: boolean;
  /** Contributors and reviewers: the brands they work on, with everything below them. */
  scope: Set<string>;
  brands: Brand[]; byId: Map<string, Brand>;
  visible: (id: string) => boolean;
  /** Restricted itself or sits under a restricted brand. */
  isRestricted: (id: string) => boolean;
};

export async function access(c: Context<AppEnv>): Promise<Access> {
  const m = requireDivision(c, 'marketing');
  const db = c.env.DB;
  const r = await db.prepare('SELECT role, brand_ids FROM mc_roles WHERE member_id = ?').bind(m.id).first<{ role: McRole; brand_ids: string }>();
  const role: McRole = isOwner(m) ? 'Executive' : r?.role ?? (isAdmin(m) ? 'Manager' : 'Contributor');
  const { results: brands } = await db.prepare('SELECT * FROM mc_brands ORDER BY sort, name').all<Brand>();
  const byId = new Map(brands.map(b => [b.id, b]));
  const seeRestricted = role === 'Executive' || hasDivision(m, 'properties');
  const restrictedMemo = new Map<string, boolean>();
  const isRestricted = (id: string): boolean => {
    if (restrictedMemo.has(id)) return restrictedMemo.get(id)!;
    const b = byId.get(id);
    const v = !!b && (!!b.restricted || (!!b.parent_id && isRestricted(b.parent_id)));
    restrictedMemo.set(id, v);
    return v;
  };
  const scope = new Set<string>();
  if (r && (role === 'Contributor' || role === 'Reviewer')) for (const id of JSON.parse(r.brand_ids || '[]') as string[]) for (const d of descendants(brands, id)) scope.add(d);
  return { m, role, seeRestricted, scope, brands, byId, isRestricted, visible: id => byId.has(id) && (seeRestricted || !isRestricted(id)) };
}

export function descendants(brands: Brand[], id: string): string[] {
  const out = [id];
  for (let i = 0; i < out.length; i++) for (const b of brands) if (b.parent_id === out[i]) out.push(b.id);
  return out;
}
export const pathOf = (a: Access, id: string) => {
  const names: string[] = [];
  for (let b = a.byId.get(id); b; b = b.parent_id ? a.byId.get(b.parent_id) : undefined) names.unshift(b.name);
  return names.join(' › ');
};
export const canEditBrands = (a: Access) => a.role === 'Executive' || a.role === 'Manager';
const canEditChannelFor = (a: Access, brandIds: string[]) =>
  canEditBrands(a) || (a.role === 'Contributor' && brandIds.length > 0 && brandIds.some(id => a.scope.has(id)));
function needBrandEditor(a: Access) { if (!canEditBrands(a)) fail(403, 'Only the marketing executive and managers can change the brand registry.'); }
export function seeBrand(a: Access, id: string) { if (!a.visible(id)) fail(404, 'Brand not found.'); return a.byId.get(id)!; }

/* ---------------- History ---------------- */

export const histStmt = (c: Context<AppEnv>, type: string, id: string, action: string, changes: Record<string, [unknown, unknown]> = {}) =>
  c.env.DB.prepare('INSERT INTO mc_history (id, entity_type, entity_id, at, actor_id, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(newId(), type, id, nowIso(), c.get('member').id, action, JSON.stringify(changes));
export function diff(before: Row, after: Row, cols: string[]) {
  const out: Record<string, [unknown, unknown]> = {};
  for (const k of cols) if (String(before[k] ?? '') !== String(after[k] ?? '')) out[k] = [before[k] ?? null, after[k] ?? null];
  return out;
}
export async function historyFor(c: Context<AppEnv>, type: string, id: string) {
  const { results } = await c.env.DB.prepare(`SELECT h.*, m.name AS actor_name FROM mc_history h LEFT JOIN members m ON m.id = h.actor_id
    WHERE h.entity_type = ? AND h.entity_id = ? ORDER BY h.at DESC LIMIT 200`).bind(type, id).all<Row>();
  return results.map(h => ({ ...toApi(h), changes: JSON.parse(String(h.changes || '{}')) }));
}

/** Passwords never belong in Momentum: only where they are kept. */
export const NO_SECRETS = /\b(password|passcode|passwd|pwd|pin)\s*[:=]\s*\S/i;
export function noSecrets(values: unknown[]) {
  if (values.some(v => typeof v === 'string' && NO_SECRETS.test(v))) fail(400, 'That looks like a password. Momentum never stores passwords: record where it is kept instead (for example “1Password › Marketing vault”).');
}

export async function marketingPeople(c: Context<AppEnv>) {
  const { results } = await c.env.DB.prepare(`SELECT id, name, email, role, divisions FROM members WHERE active = 1 AND (role = 'Owner' OR divisions LIKE '%"marketing"%') ORDER BY name`).all<Row>();
  return results;
}
export async function checkPerson(c: Context<AppEnv>, id: string | null | undefined, what: string) {
  if (!id) return null;
  if (!(await marketingPeople(c)).some(p => p.id === id)) fail(400, `Choose an active Marketing staff member as ${what}.`);
  return id;
}

/* ---------------- Who am I ---------------- */

mcc.get('/me', async c => {
  const a = await access(c);
  return c.json({
    id: a.m.id, role: a.role, scope: [...a.scope], seeRestricted: a.seeRestricted,
    canEditBrands: canEditBrands(a), canImport: canEditBrands(a), canManageRoles: isAdmin(a.m),
    people: (await marketingPeople(c)).map(p => ({ id: p.id, name: p.name })),
  });
});

/* ---------------- Brands ---------------- */

const BRAND_COLS = ['parent_id', 'name', 'category', 'status', 'priority', 'mandate', 'legal_entity', 'markets', 'practice_areas', 'owner_id', 'objectives',
  'tagline', 'guidelines', 'launch_date', 'to_confirm', 'restricted', 'legacy_brand', 'sort'];
const brandIn = z.object({
  parentId: z.string().nullable().default(null),
  name: z.string().trim().min(1, 'is required').max(160),
  category: z.enum(MC_CATEGORIES),
  status: z.enum(MC_BRAND_STATUSES).default('Planned'),
  priority: z.enum(MC_PRIORITIES).default('Normal'),
  mandate: text(1000), legalEntity: text(200), markets: text(300),
  practiceAreas: z.array(z.string().trim().min(1).max(100)).max(30).default([]),
  ownerId: z.string().nullable().default(null),
  objectives: text(2000), tagline: text(200), guidelines: text(4000), launchDate: optDate, toConfirm: text(1000),
  restricted: z.boolean().default(false), legacyBrand: text(100), sort: z.number().int().min(0).max(9999).default(0),
});

const brandOut = (a: Access, b: Brand, extra: Row = {}) => {
  const o = toApi<Row>(b);
  return { ...o, practiceAreas: JSON.parse(String(b.practice_areas || '[]')), restricted: !!b.restricted, path: pathOf(a, b.id), ...extra };
};

mcc.get('/brands', async c => {
  const a = await access(c);
  const { results: counts } = await c.env.DB.prepare(`SELECT bc.brand_id, COUNT(*) AS n FROM mc_brand_channels bc JOIN mc_channels ch ON ch.id = bc.channel_id
    WHERE ch.status <> 'Archived' GROUP BY bc.brand_id`).all<{ brand_id: string; n: number }>();
  const n = new Map(counts.map(r => [r.brand_id, r.n]));
  return c.json({ brands: a.brands.filter(b => a.visible(b.id)).map(b => brandOut(a, b, { channelCount: n.get(b.id) ?? 0 })) });
});

mcc.get('/brands/:id', async c => {
  const a = await access(c);
  const b = seeBrand(a, c.req.param('id')), db = c.env.DB;
  const { results: links } = await db.prepare(`SELECT * FROM mc_brand_links WHERE brand_id = ?1 OR linked_brand_id = ?1 ORDER BY created_at`).bind(b.id).all<Row>();
  const { results: channels } = await db.prepare(`SELECT ch.*, bc.cadence AS brand_cadence, (SELECT COUNT(*) FROM mc_brand_channels x WHERE x.channel_id = ch.id) AS brand_count
    FROM mc_brand_channels bc JOIN mc_channels ch ON ch.id = bc.channel_id WHERE bc.brand_id = ? ORDER BY ch.platform, ch.account_name`).bind(b.id).all<Row>();
  const { results: na } = await db.prepare('SELECT platform, reason FROM mc_not_applicable WHERE brand_id = ? ORDER BY platform').bind(b.id).all<Row>();
  // Work recorded before the Command Centre used the older brand names; show what is linked by that name.
  let legacy: Row = {};
  if (b.legacy_brand) {
    const one = async (sql: string) => Number((await db.prepare(sql).bind(b.legacy_brand).first<{ n: number }>())?.n ?? 0);
    legacy = {
      campaigns: await one('SELECT COUNT(*) AS n FROM campaigns WHERE brand = ?'),
      tasks: await one('SELECT COUNT(*) AS n FROM tasks WHERE brand = ?'),
      expenses: await one("SELECT COUNT(*) AS n FROM expenses WHERE scope = 'marketing' AND brand = ?"),
    };
  }
  const owner = b.owner_id ? await db.prepare('SELECT name FROM members WHERE id = ?').bind(b.owner_id).first<{ name: string }>() : null;
  return c.json({
    brand: brandOut(a, b, { ownerName: owner?.name ?? '' }),
    children: a.brands.filter(x => x.parent_id === b.id && a.visible(x.id)).map(x => brandOut(a, x)),
    links: links.filter(l => a.visible(String(l.brand_id)) && a.visible(String(l.linked_brand_id))).map(l => {
      const other = String(l.brand_id === b.id ? l.linked_brand_id : l.brand_id);
      return { id: l.id, relation: l.relation, note: l.note, otherId: other, otherPath: pathOf(a, other), direction: l.brand_id === b.id ? 'out' : 'in' };
    }),
    channels: channels.map(ch => ({ ...toApi<Row>(ch), shared: Number(ch.brand_count) > 1 })),
    notApplicable: na,
    legacy,
    history: await historyFor(c, 'brand', b.id),
    canEdit: canEditBrands(a),
    canEditChannels: canEditChannelFor(a, [b.id]),
  });
});

function checkParent(a: Access, id: string | null, parentId: string | null) {
  if (!parentId) return;
  if (!a.visible(parentId)) fail(400, 'Choose a parent brand from the directory.');
  if (id && descendants(a.brands, id).includes(parentId)) fail(400, 'A brand can’t sit under itself or under one of its own sub-brands.');
}
function checkDuplicate(a: Access, id: string | null, parentId: string | null, name: string) {
  const slug = brandSlug(name);
  const dup = a.brands.find(b => b.id !== id && (b.parent_id ?? null) === (parentId ?? null) && b.slug === slug);
  if (dup) fail(409, `“${dup.name}” already exists ${parentId ? `under ${pathOf(a, parentId)}` : 'as a primary brand'}.`);
  return slug;
}
const brandValues = (v: z.infer<typeof brandIn>) => [v.parentId, v.name, v.category, v.status, v.priority, v.mandate, v.legalEntity, v.markets,
  JSON.stringify(v.practiceAreas), v.ownerId, v.objectives, v.tagline, v.guidelines, v.launchDate, v.toConfirm, v.restricted ? 1 : 0, v.legacyBrand, v.sort];

/**
 * The launch gate: a brand becomes active only with an approved launch, an accountable owner, every identity item done
 * (or marked not applicable with a reason) and a channel plan. Legal jurisdictions also need the executive's recorded
 * clearance: licensing, permitted practice areas, the entity and advertising rules.
 */
export async function launchProblems(c: Context<AppEnv>, b: { id: string; category: string; owner_id?: unknown; practice_areas?: unknown }) {
  const l = await c.env.DB.prepare('SELECT * FROM mc_launches WHERE brand_id = ?').bind(b.id).first<Row>();
  const out: string[] = [];
  if (!b.owner_id) out.push('Name an accountable owner.');
  let list: Record<string, { state?: string }> = {};
  try { list = JSON.parse(String(l?.checklist ?? '{}')); } catch { list = {}; }
  const open = LAUNCH_ITEMS.filter(k => !['Done', 'Not applicable'].includes(String(list[k]?.state ?? '')));
  if (open.length) out.push(`Finish the launch checklist: ${open.join(', ')}.`);
  if (!String(l?.channel_plan ?? '').trim()) out.push('Write the channel plan.');
  if (b.category === 'Jurisdiction') {
    if (!JSON.parse(String(b.practice_areas || '[]')).length) out.push('Record the practice areas authorized for marketing.');
    if (!l?.licensing_ref || !l?.entity_name) out.push('Record the licensing reference and the entity that may advertise.');
    if (!l?.legal_cleared_at) out.push('The executive hasn’t recorded legal clearance for this jurisdiction.');
  }
  if (!l?.approved_at) out.push('The launch hasn’t been approved by the executive.');
  return out;
}

mcc.post('/brands', async c => {
  const a = await access(c);
  needBrandEditor(a);
  const v = await body(c, brandIn);
  if (v.restricted && a.role !== 'Executive') fail(403, 'Only the marketing executive can restrict a brand.');
  if (v.status === 'Archived') fail(400, 'A new brand can’t start archived.');
  if (v.status === 'Active') fail(400, 'A new brand starts as planned or in development, and becomes active through the brand launch tracker.');
  checkParent(a, null, v.parentId);
  const slug = checkDuplicate(a, null, v.parentId, v.name);
  await checkPerson(c, v.ownerId, 'owner');
  const id = newId(), t = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO mc_brands (id, ${BRAND_COLS.join(', ')}, slug, created_by, created_at, updated_by, updated_at) VALUES (?, ${BRAND_COLS.map(() => '?').join(', ')}, ?, ?, ?, ?, ?)`)
      .bind(id, ...brandValues(v), slug, a.m.id, t, a.m.id, t),
    histStmt(c, 'brand', id, 'Created'),
  ]);
  await audit(c, 'Created marketing brand', v.name, v.restricted || (v.parentId && a.isRestricted(v.parentId)) ? 'properties' : 'general');
  return c.json({ id }, 201);
});

mcc.put('/brands/:id', async c => {
  const a = await access(c);
  needBrandEditor(a);
  const b = seeBrand(a, c.req.param('id'));
  const v = await body(c, brandIn.extend({ rev }));
  if (!!v.restricted !== !!b.restricted && a.role !== 'Executive') fail(403, 'Only the marketing executive can change whether a brand is restricted.');
  checkParent(a, b.id, v.parentId);
  const slug = checkDuplicate(a, b.id, v.parentId, v.name);
  if (v.ownerId !== b.owner_id) await checkPerson(c, v.ownerId, 'owner');
  if (v.status === 'Archived' && b.status !== 'Archived') {
    const live = a.brands.filter(x => x.parent_id === b.id && x.status !== 'Archived');
    if (live.length) fail(409, `Archive or move its sub-brands first: ${live.map(x => x.name).join(', ')}.`);
  }
  if (v.status !== 'Archived' && v.parentId && a.byId.get(v.parentId)?.status === 'Archived') fail(400, 'The parent brand is archived. Restore it first.');
  if (v.status === 'Active' && (b.status === 'Planned' || b.status === 'In development')) {
    const p = await launchProblems(c, { id: b.id, category: v.category, owner_id: v.ownerId, practice_areas: JSON.stringify(v.practiceAreas) });
    if (p.length) fail(409, `${v.name} can’t go active yet. ${p.join(' ')}`);
  }
  const archivedAt = v.status === 'Archived' ? b.archived_at ?? nowIso() : null;
  const after: Row = {
    parent_id: v.parentId, name: v.name, category: v.category, status: v.status, priority: v.priority, mandate: v.mandate, legal_entity: v.legalEntity,
    markets: v.markets, practice_areas: JSON.stringify(v.practiceAreas), owner_id: v.ownerId, objectives: v.objectives, tagline: v.tagline,
    guidelines: v.guidelines, launch_date: v.launchDate, to_confirm: v.toConfirm, restricted: v.restricted ? 1 : 0, legacy_brand: v.legacyBrand, sort: v.sort,
  };
  const changes = diff(b, after, BRAND_COLS);
  if (b.rev !== v.rev) fail(409, 'This brand was changed by someone else since you opened it. Refresh and try again.');
  if (!Object.keys(changes).length) return c.json({ ok: true, rev: b.rev });
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE mc_brands SET ${BRAND_COLS.map(k => `${k} = ?`).join(', ')}, slug = ?, archived_at = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
      .bind(...brandValues(v), slug, archivedAt, a.m.id, nowIso(), b.id, v.rev),
    histStmt(c, 'brand', b.id, v.status === 'Archived' && b.status !== 'Archived' ? 'Archived' : b.status === 'Archived' && v.status !== 'Archived' ? 'Restored' : 'Edited', changes),
  ]);
  await audit(c, 'Edited marketing brand', v.name, a.isRestricted(b.id) || v.restricted ? 'properties' : 'general');
  return c.json({ ok: true, rev: v.rev + 1 });
});

mcc.post('/brands/:id/links', async c => {
  const a = await access(c);
  needBrandEditor(a);
  const b = seeBrand(a, c.req.param('id'));
  const v = await body(c, z.object({ linkedBrandId: z.string(), relation: z.enum(MC_LINK_RELATIONS).default('Audience'), note: text(300) }));
  seeBrand(a, v.linkedBrandId);
  if (v.linkedBrandId === b.id) fail(400, 'Choose a different brand to link.');
  const exists = await c.env.DB.prepare('SELECT 1 FROM mc_brand_links WHERE (brand_id = ?1 AND linked_brand_id = ?2) OR (brand_id = ?2 AND linked_brand_id = ?1)').bind(b.id, v.linkedBrandId).first();
  if (exists) fail(409, 'These brands are already linked.');
  const id = newId();
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO mc_brand_links (id, brand_id, linked_brand_id, relation, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, b.id, v.linkedBrandId, v.relation, v.note, a.m.id, nowIso()),
    histStmt(c, 'brand', b.id, `Linked to ${pathOf(a, v.linkedBrandId)} (${v.relation})`),
    histStmt(c, 'brand', v.linkedBrandId, `Linked to ${pathOf(a, b.id)} (${v.relation})`),
  ]);
  return c.json({ id }, 201);
});

mcc.delete('/brands/:id/links/:linkId', async c => {
  const a = await access(c);
  needBrandEditor(a);
  const b = seeBrand(a, c.req.param('id'));
  const l = await c.env.DB.prepare('SELECT * FROM mc_brand_links WHERE id = ? AND (brand_id = ?2 OR linked_brand_id = ?2)').bind(c.req.param('linkId'), b.id).first<Row>();
  if (!l) fail(404, 'Link not found.');
  const other = String(l!.brand_id === b.id ? l!.linked_brand_id : l!.brand_id);
  seeBrand(a, other);
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM mc_brand_links WHERE id = ?').bind(l!.id),
    histStmt(c, 'brand', b.id, `Unlinked from ${pathOf(a, other)}`),
    histStmt(c, 'brand', other, `Unlinked from ${pathOf(a, b.id)}`),
  ]);
  return c.json({ ok: true });
});

/* ---------------- Channels ---------------- */

const CHANNEL_COLS = ['platform', 'account_name', 'handle', 'url', 'external_id', 'owner_id', 'backup_owner_id', 'custodian', 'password_location', 'status',
  'launch_date', 'audience', 'cadence', 'timezone', 'socialpilot', 'last_published', 'next_scheduled', 'followers', 'engagement', 'metric_date', 'notes'];
const webUrl = z.union([z.string().trim().max(500).regex(/^https?:\/\/\S+$/i, 'must be a web address starting with https://'), z.literal('')]).default('');
const channelIn = z.object({
  platform: z.enum(MC_PLATFORMS),
  accountName: text(160), handle: text(120), url: webUrl, externalId: text(120),
  ownerId: z.string().nullable().default(null), backupOwnerId: z.string().nullable().default(null),
  custodian: text(160), passwordLocation: text(200),
  status: z.enum(MC_CHANNEL_STATUSES).default('Proposed'),
  launchDate: optDate, audience: text(300), cadence: text(120), timezone: z.string().trim().min(1).max(60).default('America/Toronto'),
  socialpilot: z.enum(MC_SOCIALPILOT).default('Unknown'),
  lastPublished: optDate, nextScheduled: optDate,
  followers: z.number().int().min(0).nullable().default(null), engagement: text(60), metricDate: optDate,
  notes: text(2000),
});
const channelValues = (v: z.infer<typeof channelIn>) => [v.platform, v.accountName, v.handle, v.url, v.externalId, v.ownerId, v.backupOwnerId, v.custodian,
  v.passwordLocation, v.status, v.launchDate, v.audience, v.cadence, v.timezone, v.socialpilot, v.lastPublished, v.nextScheduled, v.followers, v.engagement, v.metricDate, v.notes];
const channelRow = (v: z.infer<typeof channelIn>): Row => Object.fromEntries(CHANNEL_COLS.map((k, i) => [k, channelValues(v)[i]]));
function checkChannel(v: z.infer<typeof channelIn>) {
  if (!v.accountName && !v.handle && !v.url) fail(400, 'Give the account name, handle or web address so the channel can be found.');
  if (v.followers !== null && !v.metricDate) fail(400, 'Give the date the follower count was taken.');
  noSecrets([v.accountName, v.handle, v.custodian, v.passwordLocation, v.notes, v.audience]);
}

const normUrl = (u: string) => u.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
const normHandle = (h: string) => h.trim().toLowerCase().replace(/^@/, '');
/** The existing channel this would duplicate: same platform and the same web address or handle. */
async function findDuplicate(c: Context<AppEnv>, platform: string, url: string, handle: string, exceptId = '') {
  if (!url && !handle) return null;
  const { results } = await c.env.DB.prepare('SELECT id, platform, account_name, handle, url FROM mc_channels WHERE platform = ? AND id <> ?').bind(platform, exceptId).all<Row>();
  return results.find(r => (url && r.url && normUrl(String(r.url)) === normUrl(url)) || (handle && r.handle && normHandle(String(r.handle)) === normHandle(handle))) ?? null;
}
const dupMessage = (d: Row) => `This ${d.platform} account is already recorded (${d.account_name || d.handle || d.url}). Link it to more brands instead of adding it twice.`;

/** Channels with their brands; a channel linked only to restricted brands stays hidden from those who can't see them. */
async function loadChannels(c: Context<AppEnv>, a: Access, where = '', args: unknown[] = []) {
  const db = c.env.DB;
  const { results: chans } = await db.prepare(`SELECT ch.*, o.name AS owner_name, bo.name AS backup_owner_name FROM mc_channels ch
    LEFT JOIN members o ON o.id = ch.owner_id LEFT JOIN members bo ON bo.id = ch.backup_owner_id ${where} ORDER BY ch.platform, ch.account_name, ch.handle`).bind(...args).all<Row>();
  const { results: links } = await db.prepare('SELECT brand_id, channel_id, cadence FROM mc_brand_channels').all<Row>();
  const byChannel = new Map<string, string[]>();
  for (const l of links) byChannel.set(String(l.channel_id), [...(byChannel.get(String(l.channel_id)) ?? []), String(l.brand_id)]);
  type ChannelOut = Row & { id: string; platform: string; accountName: string; handle: string; url: string; status: string; ownerId: string | null; backupOwnerId: string | null;
    verifiedAt: string | null; brandIds: string[]; brands: { id: string; path: string }[]; shared: boolean; unverified: boolean; canEdit: boolean };
  return chans.flatMap((ch): ChannelOut[] => {
    const all = byChannel.get(String(ch.id)) ?? [];
    const seen = all.filter(id => a.visible(id));
    if (all.length && !seen.length) return [];
    return [{
      ...toApi<Row>(ch), brandIds: seen, brands: seen.map(id => ({ id, path: pathOf(a, id) })), shared: all.length > 1,
      unverified: !ch.verified_at, canEdit: canEditChannelFor(a, all),
    } as ChannelOut];
  });
}
async function seeChannel(c: Context<AppEnv>, a: Access, id: string) {
  const [ch] = await loadChannels(c, a, 'WHERE ch.id = ?', [id]);
  if (!ch) fail(404, 'Channel not found.');
  return ch!;
}
const channelScope = (a: Access, brandIds: string[]) => brandIds.some(id => a.isRestricted(id)) ? 'properties' as const : 'general' as const;

mcc.get('/channels', async c => {
  const a = await access(c);
  return c.json({ channels: await loadChannels(c, a) });
});

mcc.get('/channels/:id', async c => {
  const a = await access(c);
  const ch = await seeChannel(c, a, c.req.param('id'));
  return c.json({ channel: ch, history: await historyFor(c, 'channel', String(ch.id)) });
});

mcc.post('/channels', async c => {
  const a = await access(c);
  const v = await body(c, channelIn.extend({ brandIds: z.array(z.string()).min(1, 'Choose at least one brand.').max(30) }));
  for (const id of v.brandIds) seeBrand(a, id);
  if (!canEditChannelFor(a, v.brandIds)) fail(403, 'You can add channels only for the brands you are assigned to.');
  checkChannel(v);
  await checkPerson(c, v.ownerId, 'owner'); await checkPerson(c, v.backupOwnerId, 'backup owner');
  const dup = await findDuplicate(c, v.platform, v.url, v.handle);
  if (dup) fail(409, dupMessage(dup));
  const id = newId(), t = nowIso(), db = c.env.DB;
  await db.batch([
    db.prepare(`INSERT INTO mc_channels (id, ${CHANNEL_COLS.join(', ')}, created_by, created_at, updated_by, updated_at) VALUES (?, ${CHANNEL_COLS.map(() => '?').join(', ')}, ?, ?, ?, ?)`)
      .bind(id, ...channelValues(v), a.m.id, t, a.m.id, t),
    ...[...new Set(v.brandIds)].map(b => db.prepare('INSERT INTO mc_brand_channels (brand_id, channel_id, created_by, created_at) VALUES (?, ?, ?, ?)').bind(b, id, a.m.id, t)),
    histStmt(c, 'channel', id, `Created for ${v.brandIds.map(b => pathOf(a, b)).join('; ')}`),
  ]);
  await audit(c, 'Added marketing channel', `${v.platform} ${v.accountName || v.handle || v.url}`, channelScope(a, v.brandIds));
  return c.json({ id }, 201);
});

mcc.put('/channels/:id', async c => {
  const a = await access(c);
  const ch = await seeChannel(c, a, c.req.param('id'));
  if (!ch.canEdit) fail(403, 'You can edit channels only for the brands you are assigned to.');
  const v = await body(c, channelIn.extend({ rev }));
  checkChannel(v);
  if (v.ownerId !== ch.ownerId) await checkPerson(c, v.ownerId, 'owner');
  if (v.backupOwnerId !== ch.backupOwnerId) await checkPerson(c, v.backupOwnerId, 'backup owner');
  const dup = await findDuplicate(c, v.platform, v.url, v.handle, String(ch.id));
  if (dup) fail(409, dupMessage(dup));
  const before = await c.env.DB.prepare('SELECT * FROM mc_channels WHERE id = ?').bind(ch.id).first<Row>();
  const changes = diff(before!, channelRow(v), CHANNEL_COLS);
  if (!Object.keys(changes).length) return c.json({ ok: true, rev: before!.rev });
  const res = await c.env.DB.prepare(`UPDATE mc_channels SET ${CHANNEL_COLS.map(k => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
    .bind(...channelValues(v), a.m.id, nowIso(), ch.id, v.rev).run();
  if (!res.meta.changes) fail(409, 'This channel was changed by someone else since you opened it. Refresh and try again.');
  await histStmt(c, 'channel', String(ch.id), 'Edited', changes).run();
  await audit(c, 'Edited marketing channel', `${v.platform} ${v.accountName || v.handle || v.url}`, channelScope(a, ch.brandIds as string[]));
  return c.json({ ok: true, rev: v.rev + 1 });
});

/** Someone checked the account, handle and web address against the live platform. */
mcc.post('/channels/:id/verify', async c => {
  const a = await access(c);
  const ch = await seeChannel(c, a, c.req.param('id'));
  if (!ch.canEdit) fail(403, 'You can verify channels only for the brands you are assigned to.');
  const t = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE mc_channels SET verified_at = ?, verified_by = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ?').bind(t, a.m.id, a.m.id, t, ch.id),
    histStmt(c, 'channel', String(ch.id), 'Verified', { verified_at: [ch.verifiedAt ?? null, t] }),
  ]);
  return c.json({ ok: true });
});

/** One account, more brands: a shared channel is a single record linked to each brand. */
mcc.post('/channels/:id/brands', async c => {
  const a = await access(c);
  const ch = await seeChannel(c, a, c.req.param('id'));
  const v = await body(c, z.object({ brandId: z.string(), cadence: text(120) }));
  seeBrand(a, v.brandId);
  if (!ch.canEdit || !canEditChannelFor(a, [v.brandId])) fail(403, 'You can link channels only to the brands you are assigned to.');
  if ((ch.brandIds as string[]).includes(v.brandId)) fail(409, 'This channel is already linked to that brand.');
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO mc_brand_channels (brand_id, channel_id, cadence, created_by, created_at) VALUES (?, ?, ?, ?, ?)').bind(v.brandId, ch.id, v.cadence, a.m.id, nowIso()),
    histStmt(c, 'channel', String(ch.id), `Linked to ${pathOf(a, v.brandId)}`),
    histStmt(c, 'brand', v.brandId, `Channel linked: ${ch.platform} ${ch.accountName || ch.handle || ch.url}`),
  ]);
  return c.json({ ok: true });
});

mcc.delete('/channels/:id/brands/:brandId', async c => {
  const a = await access(c);
  const ch = await seeChannel(c, a, c.req.param('id'));
  const brandId = c.req.param('brandId');
  seeBrand(a, brandId);
  if (!ch.canEdit) fail(403, 'You can unlink channels only for the brands you are assigned to.');
  const { results } = await c.env.DB.prepare('SELECT brand_id FROM mc_brand_channels WHERE channel_id = ?').bind(ch.id).all<Row>();
  if (!results.some(r => r.brand_id === brandId)) fail(404, 'This channel isn’t linked to that brand.');
  if (results.length === 1) fail(400, 'A channel needs at least one brand. Archive the channel instead.');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM mc_brand_channels WHERE channel_id = ? AND brand_id = ?').bind(ch.id, brandId),
    histStmt(c, 'channel', String(ch.id), `Unlinked from ${pathOf(a, brandId)}`),
    histStmt(c, 'brand', brandId, `Channel unlinked: ${ch.platform} ${ch.accountName || ch.handle || ch.url}`),
  ]);
  return c.json({ ok: true });
});

/* ---------------- Channel matrix ---------------- */

mcc.get('/matrix', async c => {
  const a = await access(c);
  const { results: na } = await c.env.DB.prepare('SELECT brand_id, platform, reason FROM mc_not_applicable').all<Row>();
  return c.json({
    platforms: MC_PLATFORMS,
    brands: a.brands.filter(b => a.visible(b.id)).map(b => ({ id: b.id, number: b.number ?? null, parentId: b.parent_id, name: b.name, category: b.category, status: b.status, path: pathOf(a, b.id) })),
    channels: (await loadChannels(c, a)).map(ch => ({ id: ch.id, platform: ch.platform, accountName: ch.accountName, handle: ch.handle, url: ch.url, status: ch.status, brandIds: ch.brandIds, shared: ch.shared, unverified: ch.unverified })),
    notApplicable: na.filter(r => a.visible(String(r.brand_id))).map(r => toApi(r)),
    canMark: canEditBrands(a),
  });
});

mcc.put('/matrix/na', async c => {
  const a = await access(c);
  needBrandEditor(a);
  const v = await body(c, z.object({ brandId: z.string(), platform: z.enum(MC_PLATFORMS), notApplicable: z.boolean(), reason: text(300) }));
  seeBrand(a, v.brandId);
  const db = c.env.DB;
  if (v.notApplicable) {
    await db.batch([
      db.prepare('INSERT INTO mc_not_applicable (brand_id, platform, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (brand_id, platform) DO UPDATE SET reason = excluded.reason')
        .bind(v.brandId, v.platform, v.reason, a.m.id, nowIso()),
      histStmt(c, 'brand', v.brandId, `${v.platform} marked not applicable${v.reason ? `: ${v.reason}` : ''}`),
    ]);
  } else {
    await db.batch([
      db.prepare('DELETE FROM mc_not_applicable WHERE brand_id = ? AND platform = ?').bind(v.brandId, v.platform),
      histStmt(c, 'brand', v.brandId, `${v.platform} no longer marked not applicable`),
    ]);
  }
  return c.json({ ok: true });
});

/* ---------------- Export ---------------- */

mcc.get('/channels.csv', async c => {
  const a = await access(c);
  const rows = await loadChannels(c, a);
  const head = ['Brands', 'Platform', 'Account name', 'Handle', 'URL', 'Status', 'Shared', 'Verified', 'Owner', 'Backup owner', 'Custodian', 'Password location',
    'Audience', 'Cadence', 'SocialPilot', 'Followers', 'Follower count date', 'Last published', 'Next scheduled', 'Notes'];
  const lines = rows.map(r => [(r.brands as { path: string }[]).map(b => b.path).join('; '), r.platform, r.accountName, r.handle, r.url, r.status,
    r.shared ? 'Yes' : 'No', r.verifiedAt ? String(r.verifiedAt).slice(0, 10) : 'Not verified', r.ownerName ?? '', r.backupOwnerName ?? '', r.custodian,
    r.passwordLocation, r.audience, r.cadence, r.socialpilot, r.followers ?? '', r.metricDate, r.lastPublished, r.nextScheduled, r.notes].map(csvCell).join(','));
  await audit(c, 'Exported marketing channels', `${rows.length} channels`, a.seeRestricted ? 'properties' : 'general');
  return new Response([head.join(','), ...lines].join('\r\n') + '\r\n', {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="marketing-channels-${nowIso().slice(0, 10)}.csv"` },
  });
});

/* ---------------- Import ---------------- */

const HEADERS: Record<string, string[]> = {
  brand: ['brand', 'brands', 'brandorsubbrand', 'subbrand', 'brandname'],
  platform: ['platform', 'channel', 'network', 'channeltype', 'type'],
  accountName: ['accountname', 'account', 'name', 'pagename', 'property'],
  handle: ['handle', 'username', 'user', 'accounthandle'],
  url: ['url', 'link', 'website', 'address', 'profileurl', 'weblink'],
  owner: ['owner', 'channelowner', 'responsible'],
  status: ['status', 'channelstatus'],
  cadence: ['cadence', 'frequency', 'postingcadence', 'postingfrequency'],
  audience: ['audience', 'targetaudience'],
  socialpilot: ['socialpilot', 'socialpilotstatus', 'scheduler'],
  followers: ['followers', 'followercount', 'subscribers'],
  metricDate: ['followersdate', 'followercountdate', 'metricdate', 'asof'],
  passwordLocation: ['passwordlocation', 'vault', 'vaultlocation', 'credentialslocation', 'wherepasswordkept', 'passwordmanager'],
  custodian: ['custodian', 'accessholder', 'whohasaccess'],
  notes: ['notes', 'note', 'comments', 'comment'],
};
const PLATFORM_WORDS: Record<string, string> = {
  website: 'Website', web: 'Website', site: 'Website', linkedin: 'LinkedIn', instagram: 'Instagram', ig: 'Instagram', facebook: 'Facebook', fb: 'Facebook',
  youtube: 'YouTube', yt: 'YouTube', tiktok: 'TikTok', x: 'X (Twitter)', twitter: 'X (Twitter)', xtwitter: 'X (Twitter)', threads: 'Threads', pinterest: 'Pinterest',
  newsletter: 'Newsletter', email: 'Newsletter', emailnewsletter: 'Newsletter', podcast: 'Podcast', kdp: 'KDP / Amazon', amazon: 'KDP / Amazon', kdpamazon: 'KDP / Amazon',
  amazonkdp: 'KDP / Amazon', propertylistings: 'Property listings', listings: 'Property listings', directory: 'Directory', paidads: 'Paid ads', ads: 'Paid ads', other: 'Other',
};
const STATUS_WORDS: Record<string, string> = {
  active: 'Active', live: 'Active', paused: 'Paused', inactive: 'Paused', dormant: 'Paused', archived: 'Archived', closed: 'Archived', retired: 'Archived',
  proposed: 'Proposed', planned: 'Proposed', idea: 'Proposed', setup: 'Setup', 'inprogress': 'Setup', 'indevelopment': 'Setup', building: 'Setup',
};
const SP_WORDS: Record<string, string> = { connected: 'Connected', yes: 'Connected', y: 'Connected', notconnected: 'Not connected', no: 'Not connected', n: 'Not connected', notsupported: 'Not supported', unknown: 'Unknown' };
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

type ImportRow = {
  line: number; brandIds: string[]; platform: string; accountName: string; handle: string; url: string; ownerId: string | null; status: string;
  cadence: string; audience: string; socialpilot: string; followers: number | null; metricDate: string; passwordLocation: string; custodian: string; notes: string;
  errors: string[]; notes2: string[];
};

function readTable(bytes: Uint8Array, fileName: string): string[][] {
  const xlsx = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (xlsx) {
    let book: Map<string, string[][]>;
    try { book = readXlsx(bytes); } catch { return fail(400, 'That file couldn’t be read as an Excel workbook (.xlsx).'); }
    // The first sheet with a Platform column.
    for (const rows of book.values()) {
      const hi = rows.findIndex(r => r.some(h => HEADERS.platform.includes(key(h))));
      if (hi >= 0) return rows.slice(hi);
    }
    return fail(400, 'No sheet in that workbook has a Platform column.');
  }
  if (/\.xls$/i.test(fileName)) fail(400, 'Save the spreadsheet as .xlsx or .csv first (older .xls files can’t be read).');
  const t = new TextDecoder().decode(bytes).replace(/^﻿/, '');
  const rows = parseCsv(t);
  const hi = rows.findIndex(r => r.some(h => HEADERS.platform.includes(key(h))));
  if (hi < 0) fail(400, 'The file needs a header row with at least Brand and Platform columns.');
  return rows.slice(hi);
}

function resolveBrand(a: Access, ref: string): { id?: string; error?: string } {
  const parts = ref.split(/\s*(?:>|›|\/)\s*/).map(brandSlug).filter(Boolean);
  if (!parts.length) return { error: 'No brand given.' };
  const visible = a.brands.filter(b => a.visible(b.id) && b.status !== 'Archived');
  const pathSlugs = (b: Brand) => { const out: string[] = []; for (let x: Brand | undefined = b; x; x = x.parent_id ? a.byId.get(x.parent_id) : undefined) out.unshift(x.slug); return out; };
  let hits = visible.filter(b => { const p = pathSlugs(b); return parts.every((s, i) => p[p.length - parts.length + i] === s) && p.length >= parts.length; });
  if (!hits.length && parts.length === 1) hits = visible.filter(b => b.legacy_brand && brandSlug(b.legacy_brand) === parts[0]);
  if (hits.length === 1) return { id: hits[0].id };
  if (!hits.length) return { error: `Brand “${ref}” isn’t in the directory.` };
  return { error: `“${ref}” matches more than one brand (${hits.map(h => pathOf(a, h.id)).join('; ')}). Write it as Parent > Child.` };
}

function parseImport(a: Access, table: string[][], people: Row[]) {
  const [head, ...body] = table;
  const col: Record<string, number> = {};
  const ignored: string[] = [];
  head.forEach((h, i) => {
    const k = key(h);
    const field = Object.entries(HEADERS).find(([, words]) => words.includes(k))?.[0];
    if (field && col[field] === undefined) col[field] = i;
    else if (/password|passcode|pwd|secret|token/i.test(h)) ignored.push(`“${h}” (Momentum never stores passwords; only where they are kept)`);
    else if (h.trim()) ignored.push(`“${h}”`);
  });
  if (col.brand === undefined) fail(400, 'The file needs a Brand column.');
  const get = (r: string[], f: string) => (col[f] === undefined ? '' : String(r[col[f]] ?? '').trim());
  const rows: ImportRow[] = [];
  body.forEach((r, i) => {
    if (!r.some(x => String(x ?? '').trim())) return;
    const errors: string[] = [], notes: string[] = [];
    const brandIds: string[] = [];
    const brandRef = get(r, 'brand');
    if (!brandRef) errors.push('No brand.');
    for (const ref of brandRef.split(/\s*;\s*/).filter(Boolean)) {
      const hit = resolveBrand(a, ref);
      if (hit.id) { if (!brandIds.includes(hit.id)) brandIds.push(hit.id); } else errors.push(hit.error!);
    }
    const pWord = get(r, 'platform');
    const platform = PLATFORM_WORDS[key(pWord)] ?? (MC_PLATFORMS as readonly string[]).find(p => key(p) === key(pWord)) ?? '';
    if (!platform) errors.push(pWord ? `Platform “${pWord}” isn’t one Momentum knows.` : 'No platform.');
    let url = get(r, 'url');
    if (url && !/^https?:\/\//i.test(url)) { if (/^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(url)) url = 'https://' + url; else { notes.push(`Web address “${url}” isn’t a link and was left out.`); url = ''; } }
    const accountName = get(r, 'accountName'), handle = get(r, 'handle');
    if (!accountName && !handle && !url) errors.push('Needs an account name, handle or web address.');
    let ownerId: string | null = null;
    const ownerWord = get(r, 'owner');
    if (ownerWord) {
      const p = people.find(x => String(x.name).toLowerCase() === ownerWord.toLowerCase() || String(x.email).toLowerCase() === ownerWord.toLowerCase())
        ?? people.filter(x => String(x.name).toLowerCase().split(/\s+/)[0] === ownerWord.toLowerCase()).reduce<Row | undefined>((acc, x, _, all) => (all.length === 1 ? x : acc), undefined);
      if (p) ownerId = String(p.id); else notes.push(`Owner “${ownerWord}” isn’t a Marketing staff member; left blank.`);
    }
    const sWord = get(r, 'status');
    const status = sWord ? STATUS_WORDS[key(sWord)] ?? '' : 'Proposed';
    if (!status) notes.push(`Status “${sWord}” wasn’t recognized; recorded as Proposed.`);
    const spWord = get(r, 'socialpilot');
    const socialpilot = spWord ? SP_WORDS[key(spWord)] ?? '' : 'Unknown';
    if (!socialpilot) notes.push(`SocialPilot “${spWord}” wasn’t recognized; recorded as Unknown.`);
    const fWord = get(r, 'followers').replace(/[,\s]/g, '');
    let followers: number | null = null;
    if (fWord) { if (/^\d+$/.test(fWord)) followers = Number(fWord); else notes.push(`Followers “${get(r, 'followers')}” isn’t a whole number; left blank.`); }
    let metricDate = get(r, 'metricDate');
    if (metricDate && !/^\d{4}-\d{2}-\d{2}$/.test(metricDate)) { notes.push(`Follower count date “${metricDate}” isn’t YYYY-MM-DD; left blank.`); metricDate = ''; }
    if (followers !== null && !metricDate) { notes.push('Follower count has no date, so it was left out (counts are only kept with the date they were taken).'); followers = null; }
    const passwordLocation = get(r, 'passwordLocation'), custodian = get(r, 'custodian'), rowNotes = get(r, 'notes');
    if ([accountName, handle, passwordLocation, custodian, rowNotes].some(v => NO_SECRETS.test(v))) errors.push('Looks like it contains a password. Record only where the password is kept.');
    if (brandIds.length && !canEditChannelFor(a, brandIds)) errors.push('You can import channels only for the brands you are assigned to.');
    rows.push({
      line: i + 2, brandIds, platform, accountName, handle, url, ownerId, status: status || 'Proposed', cadence: get(r, 'cadence'), audience: get(r, 'audience'),
      socialpilot: socialpilot || 'Unknown', followers, metricDate, passwordLocation, custodian, notes: rowNotes, errors, notes2: notes,
    });
  });
  return { rows, ignored };
}

mcc.post('/import', async c => {
  const a = await access(c);
  if (!canEditBrands(a)) fail(403, 'Only the marketing executive and managers can import channels.');
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) fail(400, 'Choose the spreadsheet to import.');
  if (bytes.length > 5_000_000) fail(413, 'That file is too large (5 MB at most).');
  const fileName = (c.req.query('name') ?? '').slice(0, 200), commit = c.req.query('commit') === '1', db = c.env.DB;
  const { rows, ignored } = parseImport(a, readTable(bytes, fileName), await marketingPeople(c));
  if (!rows.length) fail(400, 'The file has a header row but no channels under it.');

  const { results: existing } = await db.prepare('SELECT id, platform, account_name, handle, url FROM mc_channels').all<Row>();
  const { results: links } = await db.prepare('SELECT brand_id, channel_id FROM mc_brand_channels').all<Row>();
  const linked = new Set(links.map(l => `${l.brand_id}|${l.channel_id}`));
  const matchOf = (platform: string, url: string, handle: string, pool: { id: string; platform: string; url: string; handle: string }[]) =>
    (url || handle) ? pool.find(e => e.platform === platform && ((url && e.url && normUrl(e.url) === normUrl(url)) || (handle && e.handle && normHandle(e.handle) === normHandle(handle)))) : undefined;
  const pool = existing.map(e => ({ id: String(e.id), platform: String(e.platform), url: String(e.url), handle: String(e.handle), label: String(e.account_name || e.handle || e.url) }));

  type Plan = { kind: 'new'; row: ImportRow; id: string } | { kind: 'link'; row: ImportRow; channelId: string; label: string; brandIds: string[] } | { kind: 'dup'; row: ImportRow; label: string } | { kind: 'error'; row: ImportRow };
  const plans: Plan[] = [];
  const fresh: { id: string; platform: string; url: string; handle: string; row: ImportRow; brandIds: string[] }[] = [];
  for (const row of rows) {
    if (row.errors.length) { plans.push({ kind: 'error', row }); continue; }
    const old = matchOf(row.platform, row.url, row.handle, pool);
    if (old) {
      const add = row.brandIds.filter(b => !linked.has(`${b}|${old.id}`));
      add.forEach(b => linked.add(`${b}|${old.id}`));
      plans.push(add.length ? { kind: 'link', row, channelId: old.id, label: `${old.platform} ${pool.find(p => p.id === old.id)!.label}`, brandIds: add } : { kind: 'dup', row, label: `${old.platform} ${pool.find(p => p.id === old.id)!.label}` });
      continue;
    }
    // The same account listed again in this file for another brand: one shared record.
    const twin = matchOf(row.platform, row.url, row.handle, fresh);
    if (twin) {
      const f = fresh.find(x => x.id === twin.id)!;
      const add = row.brandIds.filter(b => !f.brandIds.includes(b));
      f.brandIds.push(...add);
      plans.push(add.length ? { kind: 'link', row, channelId: f.id, label: `${row.platform} ${row.accountName || row.handle || row.url} (line ${f.row.line})`, brandIds: add } : { kind: 'dup', row, label: `line ${f.row.line}` });
      continue;
    }
    const id = newId();
    fresh.push({ id, platform: row.platform, url: row.url, handle: row.handle, row, brandIds: [...row.brandIds] });
    plans.push({ kind: 'new', row, id });
  }

  const summary = {
    rows: rows.length,
    newCount: plans.filter(p => p.kind === 'new').length,
    linkCount: plans.filter(p => p.kind === 'link').length,
    duplicates: plans.filter(p => p.kind === 'dup').map(p => ({ line: p.row.line, message: `Already recorded: ${(p as { label: string }).label}` })),
    links: plans.filter(p => p.kind === 'link').map(p => ({ line: p.row.line, message: `${(p as { label: string }).label} will also be linked to ${(p as { brandIds: string[] }).brandIds.map(b => pathOf(a, b)).join('; ')}` })),
    errors: plans.filter(p => p.kind === 'error').map(p => ({ line: p.row.line, message: p.row.errors.join(' ') })),
    notes: plans.filter(p => p.row.notes2.length && p.kind !== 'error').map(p => ({ line: p.row.line, message: p.row.notes2.join(' ') })),
    preview: plans.filter(p => p.kind === 'new').slice(0, 200).map(p => ({ line: p.row.line, platform: p.row.platform, name: p.row.accountName || p.row.handle || p.row.url, brands: fresh.find(f => f.id === (p as { id: string }).id)!.brandIds.map(b => pathOf(a, b)).join('; '), status: p.row.status })),
    ignoredColumns: ignored,
  };
  if (!commit) return c.json({ committed: false, ...summary });
  if (!summary.newCount && !summary.linkCount) fail(400, 'Nothing to import: every row is already recorded or has an error.');

  const importId = newId(), t = nowIso(), me = a.m.id;
  const stmts = [db.prepare('INSERT INTO mc_imports (id, kind, file_name, rows_read, created_count, linked_count, skipped_count, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(importId, 'channels', fileName, rows.length, summary.newCount, summary.linkCount, summary.duplicates.length + summary.errors.length, me, t)];
  for (const f of fresh) {
    const r = f.row;
    stmts.push(db.prepare(`INSERT INTO mc_channels (id, platform, account_name, handle, url, owner_id, status, cadence, audience, socialpilot, followers, metric_date, password_location, custodian, notes, import_id, created_by, created_at, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(f.id, r.platform, r.accountName, r.handle, r.url, r.ownerId, r.status, r.cadence, r.audience, r.socialpilot,
      r.followers, r.metricDate, r.passwordLocation, r.custodian, r.notes, importId, me, t, me, t));
    stmts.push(histStmt(c, 'channel', f.id, `Imported from ${fileName || 'a spreadsheet'} (line ${r.line})`));
  }
  for (const f of fresh) for (const b of f.brandIds) stmts.push(db.prepare('INSERT INTO mc_brand_channels (brand_id, channel_id, import_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)').bind(b, f.id, importId, me, t));
  for (const p of plans) if (p.kind === 'link' && !fresh.some(f => f.id === p.channelId)) for (const b of p.brandIds) {
    stmts.push(db.prepare('INSERT INTO mc_brand_channels (brand_id, channel_id, import_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)').bind(b, p.channelId, importId, me, t));
    stmts.push(histStmt(c, 'channel', p.channelId, `Linked to ${pathOf(a, b)} by an import`));
  }
  stmts.push(histStmt(c, 'import', importId, 'Imported', { file: [null, fileName], created: [null, summary.newCount], linked: [null, summary.linkCount] }));
  await db.batch(stmts);
  await audit(c, 'Imported marketing channels', `${summary.newCount} new, ${summary.linkCount} linked from ${fileName || 'a spreadsheet'}`, a.seeRestricted ? 'properties' : 'general');
  return c.json({ committed: true, importId, ...summary });
});

mcc.get('/imports', async c => {
  const a = await access(c);
  if (!canEditBrands(a)) fail(403, 'Only the marketing executive and managers can see imports.');
  const { results } = await c.env.DB.prepare(`SELECT i.*, m.name AS created_by_name, u.name AS undone_by_name FROM mc_imports i LEFT JOIN members m ON m.id = i.created_by
    LEFT JOIN members u ON u.id = i.undone_by WHERE i.kind = 'channels' ORDER BY i.created_at DESC LIMIT 50`).all<Row>();
  return c.json({ imports: results.map(r => toApi(r)) });
});

/** Undo an import: remove the links it made, and the channels it created that nobody has edited since. Edited ones are kept and listed. */
mcc.post('/imports/:id/undo', async c => {
  const a = await access(c);
  if (!canEditBrands(a)) fail(403, 'Only the marketing executive and managers can undo imports.');
  const db = c.env.DB;
  const imp = await db.prepare("SELECT * FROM mc_imports WHERE id = ? AND kind = 'channels'").bind(c.req.param('id')).first<Row>();
  if (!imp) fail(404, 'Import not found.');
  if (imp!.undone_at) fail(409, 'This import was already undone.');
  const { results: chans } = await db.prepare('SELECT id, platform, account_name, handle, url, rev FROM mc_channels WHERE import_id = ?').bind(imp!.id).all<Row>();
  const removable = chans.filter(ch => Number(ch.rev) === 1);
  const kept = chans.filter(ch => Number(ch.rev) !== 1);
  // A kept channel keeps its links; everything else this import linked goes.
  const keptIds = kept.map(k => String(k.id));
  const t = nowIso();
  const stmts = [
    db.prepare(`DELETE FROM mc_brand_channels WHERE import_id = ? ${keptIds.length ? `AND channel_id NOT IN (${keptIds.map(() => '?').join(', ')})` : ''}`).bind(imp!.id, ...keptIds),
    ...removable.flatMap(ch => [
      db.prepare('DELETE FROM mc_brand_channels WHERE channel_id = ?').bind(ch.id),
      db.prepare('DELETE FROM mc_channels WHERE id = ? AND rev = 1').bind(ch.id),
      histStmt(c, 'channel', String(ch.id), 'Removed by undoing an import'),
    ]),
    db.prepare('UPDATE mc_imports SET undone_at = ?, undone_by = ? WHERE id = ?').bind(t, a.m.id, imp!.id),
    histStmt(c, 'import', String(imp!.id), 'Undone', { removed: [null, removable.length], kept: [null, kept.length] }),
  ];
  await db.batch(stmts);
  await audit(c, 'Undid marketing channel import', `${removable.length} removed, ${kept.length} kept (edited since)`);
  return c.json({ removed: removable.length, kept: kept.map(k => `${k.platform} ${k.account_name || k.handle || k.url}`) });
});

/* ---------------- Roles ---------------- */

mcc.get('/roles', async c => {
  const a = await access(c);
  const { results: rows } = await c.env.DB.prepare('SELECT r.*, u.name AS updated_by_name FROM mc_roles r LEFT JOIN members u ON u.id = r.updated_by').all<Row>();
  const byMember = new Map(rows.map(r => [String(r.member_id), r]));
  const people = await marketingPeople(c);
  return c.json({
    canManage: isAdmin(a.m),
    people: people.map(p => {
      const r = byMember.get(String(p.id));
      const role: McRole = p.role === 'Owner' ? 'Executive' : (r?.role as McRole) ?? (p.role === 'Administrator' ? 'Manager' : 'Contributor');
      const brandIds = (JSON.parse(String(r?.brand_ids ?? '[]')) as string[]).filter(id => a.visible(id));
      return { id: p.id, name: p.name, staffRole: p.role, role, set: !!r, brandIds, brands: brandIds.map(id => pathOf(a, id)), updatedByName: r?.updated_by_name ?? '', updatedAt: r?.updated_at ?? '' };
    }),
  });
});

mcc.put('/roles/:memberId', async c => {
  const a = await access(c);
  if (!isAdmin(a.m)) fail(403, 'Only administrators can assign marketing roles.');
  const id = c.req.param('memberId');
  const p = (await marketingPeople(c)).find(x => x.id === id);
  if (!p) fail(404, 'Choose an active Marketing staff member.');
  if (p!.role === 'Owner') fail(400, 'The Owner is always the marketing executive.');
  const v = await body(c, z.object({ role: z.enum(MC_ROLES).nullable(), brandIds: z.array(z.string()).max(60).default([]) }));
  for (const b of v.brandIds) seeBrand(a, b);
  const before = await c.env.DB.prepare('SELECT role, brand_ids FROM mc_roles WHERE member_id = ?').bind(id).first<Row>();
  const brandIds = v.role === 'Contributor' || v.role === 'Reviewer' ? [...new Set(v.brandIds)] : [];
  const changes = { role: [before?.role ?? '(default)', v.role ?? '(default)'] as [unknown, unknown], brands: [before?.brand_ids ?? '[]', JSON.stringify(brandIds)] as [unknown, unknown] };
  await c.env.DB.batch([
    v.role
      ? c.env.DB.prepare('INSERT INTO mc_roles (member_id, role, brand_ids, updated_by, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (member_id) DO UPDATE SET role = excluded.role, brand_ids = excluded.brand_ids, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
        .bind(id, v.role, JSON.stringify(brandIds), a.m.id, nowIso())
      : c.env.DB.prepare('DELETE FROM mc_roles WHERE member_id = ?').bind(id),
    histStmt(c, 'role', id, `Marketing role for ${p!.name}`, changes),
  ]);
  await audit(c, 'Set marketing role', `${p!.name}: ${v.role ?? 'default'}`);
  return c.json({ ok: true });
});

/* ---------------- Search ---------------- */

mcc.get('/search', async c => {
  const a = await access(c);
  const q = (c.req.query('q') ?? '').trim().toLowerCase();
  if (q.length < 2) return c.json({ results: [] });
  const has = (...v: unknown[]) => v.some(x => String(x ?? '').toLowerCase().includes(q));
  const brands = a.brands.filter(b => a.visible(b.id) && has(b.name, b.mandate, b.markets, b.tagline, b.to_confirm, b.legacy_brand, b.category))
    .map(b => ({ type: 'Brand', id: b.id, title: b.name, sub: `${b.category} · ${b.status}`, path: pathOf(a, b.id) }));
  const channels = (await loadChannels(c, a)).filter(ch => has(ch.platform, ch.accountName, ch.handle, ch.url, ch.notes, ch.audience, ch.custodian))
    .map(ch => ({ type: 'Channel', id: ch.id, title: `${ch.platform}: ${ch.accountName || ch.handle || ch.url}`, sub: ch.status, path: (ch.brands as { path: string }[]).map(b => b.path).join('; ') }));
  return c.json({ results: [...brands, ...channels].slice(0, 100) });
});
