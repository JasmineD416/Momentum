import { z } from 'zod';
import { nyDate } from '../../shared/time';
import type { Env } from '../env';
import { newId } from '../util';

/* ---------------- Warm-up ---------------- */
/** A new domain starts small and grows each week while bounces and complaints stay low. */
export const warmupSchema = z.object({
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2027-01-04.'),
  firstDay: z.number().int().min(10).max(100_000),
  growth: z.number().min(1).max(4),
});
export type Warmup = z.infer<typeof warmupSchema>;

export function parseWarmup(raw: unknown): Warmup | null {
  try { const v = warmupSchema.safeParse(JSON.parse(String(raw || ''))); return v.success ? v.data : null; } catch { return null; }
}

/** Today's limit: the warm-up step for this week, never above the sender's daily limit. */
export function effectiveLimit(sender: { daily_limit?: unknown; warmup_plan?: unknown } | null, today: string) {
  const max = Number(sender?.daily_limit ?? 0);
  const w = parseWarmup(sender?.warmup_plan);
  if (!w || today < w.startDate) return w ? Math.min(max, w.firstDay) : max;
  const weeks = Math.floor((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${w.startDate}T12:00:00Z`)) / (7 * 86400_000));
  return Math.min(max, Math.round(w.firstDay * w.growth ** Math.min(weeks, 30)));
}

/* ---------------- Circuit breaker ---------------- */
/** A brand's spam complaints over the last 7 days. Above 0.1% (with at least 100 sent) new mailings need the Owner. */
export const BREAKER = { days: 7, minSent: 100, complaintRate: 0.001 };

export async function brandBreaker(db: D1Database, brand: string, now = new Date()) {
  const since = new Date(now.getTime() - BREAKER.days * 86400_000).toISOString();
  const r = await db.prepare(`SELECT COUNT(*) AS sent, COALESCE(SUM(r.complained), 0) AS complaints FROM mailing_recipients r JOIN mailings m ON m.id = r.mailing_id
    WHERE m.brand = ? AND r.status = 'Sent' AND r.sent_at >= ?`).bind(brand, since).first<{ sent: number; complaints: number }>();
  const sent = Number(r?.sent ?? 0), complaints = Number(r?.complaints ?? 0);
  const rate = sent ? complaints / sent : 0;
  return { sent, complaints, rate, tripped: sent >= BREAKER.minSent && rate > BREAKER.complaintRate };
}
export const breakerText = (b: { complaints: number; rate: number }) =>
  `Spam complaints for this brand are ${(b.rate * 100).toFixed(2)}% over the last 7 days (${b.complaints}), above 0.1%. Jasmine must approve starting a new mailing.`;

/* ---------------- Command Centre feed ---------------- */
const MONTH_METRICS: [string, string, string][] = [
  ['Emails sent', 'SUM(m.sent_count)', 'emails'], ['Emails delivered', 'SUM(m.delivered_count)', 'emails'], ['Email clicks (people)', 'SUM(m.click_count)', 'people'],
  ['Email unsubscribes', 'SUM(m.unsubscribe_count)', 'people'], ['Email bounces', 'SUM(m.bounce_count)', 'emails'], ['Email spam complaints', 'SUM(m.complaint_count)', 'emails'],
];
export const METRIC_SOURCE = 'Momentum email';

const monthRange = (d: Date) => {
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  const start = new Date(Date.UTC(y, m, 1)), end = new Date(Date.UTC(y, m + 1, 0));
  return [start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)];
};

/**
 * Writes each brand's monthly email totals (this month and last) into the Command Centre results (mc_metrics), so
 * email doesn't need entering by hand. Safe to run repeatedly: each figure is replaced with the latest count.
 */
export async function feedMetrics(env: Env, now = new Date()) {
  const db = env.DB, observed = nyDate(now), t = now.toISOString();
  const months = [monthRange(now), monthRange(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)))];
  const stmts: D1PreparedStatement[] = [];
  for (const [from, to] of months) {
    const { results } = await db.prepare(`SELECT b.mc_brand_id AS mc, ${MONTH_METRICS.map(([, sql], i) => `${sql} AS v${i}`).join(', ')}
      FROM mailings m JOIN email_brands b ON b.id = m.brand JOIN mc_brands mb ON mb.id = b.mc_brand_id
      WHERE m.started_at IS NOT NULL AND substr(m.started_at, 1, 10) BETWEEN ? AND ? GROUP BY b.mc_brand_id`).bind(from, to).all<Record<string, number>>();
    for (const r of results) MONTH_METRICS.forEach(([metric, , unit], i) => stmts.push(db.prepare(`INSERT INTO mc_metrics (id, entity_type, entity_id, metric, value, unit, period_start, period_end, source, observed_at, note, created_at)
      VALUES (?, 'brand', ?, ?, ?, ?, ?, ?, ?, ?, 'Counted by Momentum from its own mailings.', ?)
      ON CONFLICT (entity_type, entity_id, metric, period_start, period_end, source) DO UPDATE SET value = excluded.value, observed_at = excluded.observed_at`)
      .bind(newId(), r.mc, metric, Number(r[`v${i}`] ?? 0), unit, from, to, METRIC_SOURCE, observed, t)));
  }
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}
