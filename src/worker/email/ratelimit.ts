/**
 * A small in-memory rate limiter for the public email pages (unsubscribe, preferences, sign-up forms). Momentum runs as
 * one server process, so memory is enough; a restart simply starts the counts again.
 */
const hits = new Map<string, number[]>();
let lastSweep = 0;

/** Records a hit for `key`. False when there were already `limit` hits in the last `windowMs`. */
export function allow(key: string, limit: number, windowMs: number, now = Date.now()) {
  if (now - lastSweep > 60_000) {
    lastSweep = now;
    for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > 24 * 3600_000) hits.delete(k);
  }
  const list = (hits.get(key) ?? []).filter(t => now - t < windowMs);
  if (list.length >= limit) { hits.set(key, list); return false; }
  list.push(now);
  hits.set(key, list);
  return true;
}

/** Tests only. */
export const resetLimits = () => hits.clear();

/** The visitor's address: Caddy sets X-Forwarded-For in production; the last entry is the one Caddy saw. */
export function clientIp(h: (name: string) => string | undefined) {
  const xf = (h('x-forwarded-for') ?? '').split(',').map(s => s.trim()).filter(Boolean);
  return xf[xf.length - 1] || h('x-real-ip') || 'unknown';
}
