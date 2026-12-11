import { z } from 'zod';
import { FIELD_KEY } from '../../shared/email';
import { fail } from '../util';

/**
 * Who a mailing may go to. Everything is compiled to parameterised SQL from a fixed list of fields and operators;
 * nothing the client sends is ever placed in the SQL text.
 */

/** Numbered parameters (?1, ?2 …) so pieces of SQL can be combined in any order. */
export class Params {
  readonly values: unknown[] = [];
  add(v: unknown) { this.values.push(v); return `?${this.values.length}`; }
}

/* ---------------- Segment rules ---------------- */
const FIELDS = {
  province: 's.province', country: 's.country', city: 's.city', job_title: 's.job_title', company: 's.company',
  organization_type: 's.organization_type', industry: 's.industry', email: 's.email', consent_basis: 'sub.consent_basis', email_status: 's.email_status',
} as const;
const DATE_FIELDS = { consent_date: 'sub.consent_date', subscribed_at: 'sub.created_at' } as const;
export const SEGMENT_FIELDS = [...Object.keys(FIELDS), ...Object.keys(DATE_FIELDS), 'tag', 'directory', 'segment', 'custom', 'engagement'] as const;

const textOps = z.enum(['is', 'is_not', 'in', 'not_in', 'contains', 'starts_with', 'is_empty', 'not_empty']);
const leaf = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), field: z.enum(Object.keys(FIELDS) as [keyof typeof FIELDS, ...(keyof typeof FIELDS)[]]), op: textOps, value: z.union([z.string().max(200), z.array(z.string().max(200)).max(200)]).default('') }),
  z.object({ kind: z.literal('date'), field: z.enum(Object.keys(DATE_FIELDS) as [keyof typeof DATE_FIELDS, ...(keyof typeof DATE_FIELDS)[]]), op: z.enum(['before', 'after', 'within_days']), value: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.number().int().min(0).max(36500)]) }),
  // A brand's custom field (subscribers.custom); the key is checked against the allowed pattern and sent as a parameter.
  z.object({ kind: z.literal('custom'), field: z.string().regex(FIELD_KEY), op: z.enum([...textOps.options, 'before', 'after']), value: z.union([z.string().max(200), z.array(z.string().max(200)).max(200)]).default('') }),
  // Engagement with this brand's mailings.
  z.object({ kind: z.literal('engagement'), field: z.enum(['clicked', 'delivered']), op: z.enum(['within_days', 'not_within_days']), value: z.number().int().min(1).max(3650) }),
  z.object({ kind: z.literal('member'), field: z.enum(['tag', 'directory', 'segment']), op: z.enum(['in', 'not_in']), value: z.array(z.string().min(1).max(64)).min(1).max(50) }),
]);
export type Leaf = z.infer<typeof leaf>;
export type Rule = Leaf | { all: Rule[] } | { any: Rule[] };
export const ruleSchema: z.ZodType<Rule, z.ZodTypeDef, unknown> = z.lazy(() => z.union([leaf, z.object({ all: z.array(ruleSchema).max(50) }), z.object({ any: z.array(ruleSchema).max(50) })]));

type Ctx = { p: Params; brand: string; loadSegment: (id: string) => Rule | null; depth: number; seen: Set<string>; leaves: { n: number } };

/** SQL condition for a rule tree, over `s` (subscribers) and `sub` (the brand's subscription). */
export function compileRule(rule: Rule, ctx: Ctx): string {
  if (ctx.depth > 6) fail(400, 'These rules are nested too deeply.');
  if ('all' in rule || 'any' in rule) {
    const parts = ('all' in rule ? rule.all : rule.any).map(r => compileRule(r, { ...ctx, depth: ctx.depth + 1 }));
    if (!parts.length) return '1';
    return `(${parts.join('all' in rule ? ' AND ' : ' OR ')})`;
  }
  if (++ctx.leaves.n > 100) fail(400, 'Too many conditions (100 at most).');
  const { p } = ctx;
  if (rule.kind === 'engagement') {
    const col = rule.field === 'clicked' ? 'r.first_click_at' : 'r.delivered_at';
    return `${rule.op === 'not_within_days' ? 'NOT ' : ''}EXISTS (SELECT 1 FROM mailing_recipients r JOIN mailings m ON m.id = r.mailing_id WHERE r.subscriber_id = s.id AND m.brand = ${p.add(ctx.brand)} AND ${col} >= datetime('now', ${p.add(`-${rule.value} days`)}))`;
  }
  if (rule.kind === 'custom' && (rule.op === 'before' || rule.op === 'after')) {
    const v = Array.isArray(rule.value) ? rule.value[0] ?? '' : rule.value;
    return `COALESCE(json_extract(s.custom, ${p.add(`$.${rule.field}`)}), '') ${rule.op === 'before' ? '<' : '>'} ${p.add(v.trim())} AND COALESCE(json_extract(s.custom, ${p.add(`$.${rule.field}`)}), '') <> ''`;
  }
  if (rule.kind === 'text' || rule.kind === 'custom') {
    const col = rule.kind === 'custom' ? `lower(CAST(COALESCE(json_extract(s.custom, ${p.add(`$.${rule.field}`)}), '') AS TEXT))` : `lower(${FIELDS[rule.field]})`;
    const list = (Array.isArray(rule.value) ? rule.value : [rule.value]).map(v => v.trim().toLowerCase());
    const one = list[0] ?? '';
    switch (rule.op) {
      case 'is': return `${col} = ${p.add(one)}`;
      case 'is_not': return `${col} <> ${p.add(one)}`;
      case 'in': return list.length ? `${col} IN (${list.map(v => p.add(v)).join(', ')})` : '0';
      case 'not_in': return list.length ? `${col} NOT IN (${list.map(v => p.add(v)).join(', ')})` : '1';
      case 'contains': return `instr(${col}, ${p.add(one)}) > 0`;
      case 'starts_with': return `substr(${col}, 1, ${p.add(one.length)}) = ${p.add(one)}`;
      case 'is_empty': return `${col} = ''`;
      case 'not_empty': return `${col} <> ''`;
    }
    return '0';
  }
  if (rule.kind === 'date') {
    const col = `substr(${DATE_FIELDS[rule.field]}, 1, 10)`;
    if (rule.op === 'within_days') return `${col} >= date('now', ${p.add(`-${Number(rule.value)} days`)})`;
    if (typeof rule.value !== 'string') fail(400, 'Give a date (YYYY-MM-DD).');
    return `${col} ${rule.op === 'before' ? '<' : '>'} ${p.add(rule.value)}`;
  }
  // member: tags, directories or other segments of the same brand
  const neg = rule.op === 'not_in' ? 'NOT ' : '';
  if (rule.field === 'tag')
    return `${neg}EXISTS (SELECT 1 FROM email_subscriber_tags st JOIN email_tags tg ON tg.id = st.tag_id WHERE st.subscriber_id = s.id AND tg.brand = ${p.add(ctx.brand)} AND st.tag_id IN (${rule.value.map(v => p.add(v)).join(', ')}))`;
  if (rule.field === 'directory')
    return `${neg}EXISTS (SELECT 1 FROM email_directory_members dm JOIN email_directories d ON d.id = dm.directory_id WHERE dm.subscriber_id = s.id AND d.brand = ${p.add(ctx.brand)} AND dm.directory_id IN (${rule.value.map(v => p.add(v)).join(', ')}))`;
  const parts = rule.value.map(id => {
    if (ctx.seen.has(id)) fail(400, 'A segment can’t include itself.');
    const r = ctx.loadSegment(id);
    if (!r) fail(400, 'One of the segments used here doesn’t exist for this brand.');
    return compileRule(r!, { ...ctx, depth: ctx.depth + 1, seen: new Set([...ctx.seen, id]) });
  });
  return `${neg}(${parts.join(' OR ')})`;
}

/* ---------------- Audience ---------------- */
export const audienceSchema = z.object({
  all: z.boolean().default(false),
  segments: z.array(z.string().min(1).max(64)).max(20).default([]),
  tags: z.array(z.string().min(1).max(64)).max(50).default([]),
  directories: z.array(z.string().min(1).max(64)).max(50).default([]),
  exclude: z.object({ segments: z.array(z.string().min(1).max(64)).max(20).default([]), tags: z.array(z.string().min(1).max(64)).max(50).default([]) }).default({}),
});
export type Audience = z.infer<typeof audienceSchema>;

export const parseAudience = (json: string): Audience => {
  try { return audienceSchema.parse(JSON.parse(json || '{}')); } catch { return audienceSchema.parse({}); }
};

/** Loads a brand's segments so rules can refer to each other. */
export async function segmentLoader(db: D1Database, brand: string) {
  const { results } = await db.prepare('SELECT id, rules FROM email_segments WHERE brand = ?').bind(brand).all<{ id: string; rules: string }>();
  const map = new Map(results.map(r => [r.id, JSON.parse(r.rules) as Rule]));
  return (id: string) => map.get(id) ?? null;
}

/** SQL condition picking the audience. Who can actually be emailed is decided separately by the gate. */
export function audienceCondition(a: Audience, p: Params, brand: string, loadSegment: (id: string) => Rule | null) {
  const ctx = (): Ctx => ({ p, brand, loadSegment, depth: 0, seen: new Set(), leaves: { n: 0 } });
  const include: Rule[] = [];
  if (a.segments.length) include.push({ kind: 'member', field: 'segment', op: 'in', value: a.segments });
  if (a.tags.length) include.push({ kind: 'member', field: 'tag', op: 'in', value: a.tags });
  if (a.directories.length) include.push({ kind: 'member', field: 'directory', op: 'in', value: a.directories });
  const parts: string[] = [a.all ? '1' : include.length ? compileRule({ any: include }, ctx()) : '0'];
  if (a.exclude.segments.length) parts.push(compileRule({ kind: 'member', field: 'segment', op: 'not_in', value: a.exclude.segments }, ctx()));
  if (a.exclude.tags.length) parts.push(compileRule({ kind: 'member', field: 'tag', op: 'not_in', value: a.exclude.tags }, ctx()));
  return parts.join(' AND ');
}

/* ---------------- The send-time gate ---------------- */
export const AUDIENCE_FROM = 'FROM subscriptions sub JOIN subscribers s ON s.id = sub.subscriber_id';

/**
 * Why this person can't be emailed this mailing ('' = they can). Run when the audience is built and again just before
 * each message goes out. There is no override: fixing the evidence is the only way to send.
 */
export function gateReason(p: Params, g: { brand: string; today: string; mailingId: string; frequencyCutoff: string }) {
  const brand = p.add(g.brand), today = p.add(g.today), mailing = p.add(g.mailingId), cutoff = p.add(g.frequencyCutoff);
  return `CASE
    WHEN EXISTS (SELECT 1 FROM suppressions x WHERE x.email = s.email AND x.brand = '') THEN 'Blocked: bounce, spam complaint or manual block'
    WHEN EXISTS (SELECT 1 FROM suppressions x WHERE x.email = s.email AND x.brand = ${brand}) THEN 'Blocked for this brand'
    WHEN sub.status <> 'Subscribed' THEN 'Unsubscribed'
    WHEN sub.consent_basis IN ('', 'none') THEN 'No consent basis recorded'
    WHEN sub.consent_type = 'Implied' AND (sub.implied_until = '' OR sub.implied_until < ${today}) THEN 'Implied consent has ended'
    WHEN sub.consent_basis IN ('implied_published', 'implied_disclosed') AND sub.consent_review <> 'Approved' THEN 'Consent evidence not approved'
    WHEN sub.consent_basis IN ('implied_published', 'implied_disclosed') AND NOT EXISTS (SELECT 1 FROM json_each((SELECT relevance FROM mailings WHERE id = ${mailing})) r
      WHERE lower(r.value) <> '' AND lower(r.value) IN (lower(s.organization_type), lower(s.industry))) THEN 'Not relevant to their business role'
    WHEN s.email_status = 'Invalid' THEN 'Address failed checks'
    WHEN (SELECT purpose FROM mailings WHERE id = ${mailing}) = 'marketing' AND EXISTS (SELECT 1 FROM mailing_recipients r2 JOIN mailings m2 ON m2.id = r2.mailing_id
      WHERE r2.subscriber_id = s.id AND m2.brand = ${brand} AND m2.id <> ${mailing} AND m2.purpose = 'marketing' AND r2.status = 'Sent' AND r2.sent_at > ${cutoff}) THEN 'Emailed by this brand too recently'
    ELSE '' END`;
}

export const frequencyCutoff = (now: Date, days: number) => new Date(now.getTime() - Math.max(0, days) * 86_400_000).toISOString();

/** Audience size, eligible count and the reasons the rest are blocked. */
export async function audienceSummary(db: D1Database, m: { id: string; brand: string; audience: string }, today: string, now: Date, frequencyDays: number) {
  const p = new Params();
  const brandP = p.add(m.brand);
  const cond = audienceCondition(parseAudience(m.audience), p, m.brand, await segmentLoader(db, m.brand));
  const reason = gateReason(p, { brand: m.brand, today, mailingId: m.id, frequencyCutoff: frequencyCutoff(now, frequencyDays) });
  const { results } = await db.prepare(`SELECT reason, COUNT(*) AS n FROM (SELECT ${reason} AS reason ${AUDIENCE_FROM} WHERE sub.brand = ${brandP} AND ${cond}) GROUP BY reason ORDER BY n DESC`)
    .bind(...p.values).all<{ reason: string; n: number }>();
  const eligible = Number(results.find(r => r.reason === '')?.n ?? 0);
  const blocked = results.filter(r => r.reason !== '').map(r => ({ reason: r.reason, count: Number(r.n) }));
  return { matched: eligible + blocked.reduce((a, b) => a + b.count, 0), eligible, blocked };
}
