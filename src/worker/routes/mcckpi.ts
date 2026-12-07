/**
 * Objectives against recorded results (spec section 18). A figure is only ever worked out from recorded results with a source and
 * date; with nothing recorded the result is null ("unavailable"), never zero. Only approved targets count as targets.
 */

type Row = Record<string, unknown>;
export type Kpi = {
  objectiveId: string; metric: string; unit: string; rollup: string; periodStart: string; periodEnd: string;
  baseline: number | null; target: number | null; actual: number | null; observedAt: string | null; source: string | null; points: number; status: string;
};

/** The result for one objective, within [from, to] (defaults to the objective's own period). */
export async function actualFor(db: D1Database, o: Row, from = String(o.period_start), to = String(o.period_end)): Promise<Pick<Kpi, 'actual' | 'observedAt' | 'source' | 'points'>> {
  const lo = from > String(o.period_start) ? from : String(o.period_start), hi = to < String(o.period_end) ? to : String(o.period_end);
  if (lo > hi) return { actual: null, observedAt: null, source: null, points: 0 };
  const { results } = await db.prepare(`SELECT value, observed_at, source, period_start, period_end FROM mc_metrics WHERE entity_type = ? AND entity_id = ? AND lower(metric) = lower(?)
    AND period_end >= ? AND period_end <= ? AND period_start >= ? ORDER BY period_end DESC, observed_at DESC`).bind(o.entity_type, o.entity_id, o.metric, lo, hi, lo).all<Row>();
  if (!results.length) return { actual: null, observedAt: null, source: null, points: 0 };
  const sources = [...new Set(results.map(r => String(r.source)))];
  if (o.rollup === 'Sum') {
    // Only one source is added up, so the same figure from two systems is never counted twice: the objective's own source if it has
    // results, otherwise the source with the most recent figure.
    const src = sources.find(s => s.toLowerCase() === String(o.source).toLowerCase()) ?? String(results[0].source);
    const mine = results.filter(r => r.source === src);
    return { actual: Math.round(mine.reduce((n, r) => n + Number(r.value), 0) * 100) / 100, observedAt: String(mine.map(r => r.observed_at).sort().pop()), source: src, points: mine.length };
  }
  const r = results[0];
  return { actual: Number(r.value), observedAt: String(r.observed_at), source: String(r.source), points: results.length };
}

export const kpiOut = async (db: D1Database, o: Row, from?: string, to?: string): Promise<Kpi> => ({
  objectiveId: String(o.id), metric: String(o.metric), unit: String(o.unit ?? ''), rollup: String(o.rollup ?? 'Latest'), periodStart: String(o.period_start), periodEnd: String(o.period_end),
  baseline: o.baseline == null ? null : Number(o.baseline), target: o.target == null ? null : Number(o.target), status: String(o.status),
  ...(await actualFor(db, o, from, to)),
});

/**
 * The headline measure for a brand or campaign on a date: its approved objective whose period covers the date (or, failing that,
 * the one that ended most recently). Null when no target has been approved.
 */
export async function headlineKpi(db: D1Database, type: 'brand' | 'campaign', id: string, on: string, from?: string): Promise<Kpi | null> {
  const { results } = await db.prepare(`SELECT * FROM mc_objectives WHERE entity_type = ? AND entity_id = ? AND status = 'Approved' AND period_start <= ?
    ORDER BY (period_end >= ?) DESC, period_end DESC, created_at LIMIT 1`).bind(type, id, on, on).all<Row>();
  const o = results[0];
  return o ? kpiOut(db, o, from, on < String(o.period_end) ? on : String(o.period_end)) : null;
}
