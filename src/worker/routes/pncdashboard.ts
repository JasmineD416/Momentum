import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { requireFirm } from '../policy';
import { nyDate } from '../../shared/time';

/**
 * JD Law › PNC dashboard: how many PNCs came in and how they and the firm's files ended, for today, this week (Monday to
 * Sunday), this month, the year to date, and each full past year. Dates are Toronto dates. Year to date starts again on
 * January 1; the year that just ended becomes a full-year column.
 *
 *  - New PNCs: by the date they first contacted us (the date the PNC was added, if that isn't recorded).
 *  - Retained / Advised we cannot assist / Referred out: PNCs whose status is now Retained, Not retained or Referred, dated
 *    by the retainer date (Retained only, when recorded) or else the day the PNC moved to that status.
 *  - Files settled / transferred out / closed without a monetary settlement: from the File chart's recorded outcome and date.
 */
export const pncDashboard = new Hono<AppEnv>();
pncDashboard.use('*', async (c, next) => { requireFirm(c); await next(); });

export const MEASURES = [
  { key: 'pncs', label: 'New PNCs', group: 'PNCs' },
  { key: 'retained', label: 'Retained us (became clients)', group: 'PNCs' },
  { key: 'cannotAssist', label: 'Advised we cannot assist', group: 'PNCs' },
  { key: 'referred', label: 'Referred to another lawyer (referral fee)', group: 'PNCs' },
  { key: 'settled', label: 'Files settled', group: 'Files' },
  { key: 'transferred', label: 'Files transferred out', group: 'Files' },
  { key: 'noSettlement', label: 'Files closed without a monetary settlement', group: 'Files' },
] as const;
type Key = (typeof MEASURES)[number]['key'];

const isDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const dayOf = (iso: unknown) => (typeof iso === 'string' && iso ? nyDate(new Date(iso)) : '');

/** Monday of the week containing the given YYYY-MM-DD date. */
export function weekStart(day: string) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/** Full-year columns start with 2026; earlier years (2024, 2025) aren't shown. */
const FIRST_YEAR = '2026';

pncDashboard.get('/', async c => {
  const db = c.env.DB;
  const today = c.req.query('today') && c.env.ENVIRONMENT !== 'production' && isDate(c.req.query('today')) ? c.req.query('today')! : nyDate();
  const events: { key: Key; day: string }[] = [];

  const { results: pncs } = await db.prepare(`SELECT p.id, p.status, p.created_at, json_extract(p.data, '$.firstContact') AS first_contact,
      json_extract(p.data, '$.retainerDate') AS retainer_date,
      (SELECT MAX(h.at) FROM pnc_status_history h WHERE h.pnc_id = p.id AND h.to_status = p.status) AS status_at, p.updated_at
    FROM pncs p`).all<Record<string, unknown>>();
  const outcome: Record<string, Key> = { Retained: 'retained', 'Not retained': 'cannotAssist', Referred: 'referred' };
  for (const p of pncs) {
    events.push({ key: 'pncs', day: isDate(p.first_contact) ? p.first_contact : dayOf(p.created_at) });
    const k = outcome[String(p.status)];
    if (k) events.push({ key: k, day: k === 'retained' && isDate(p.retainer_date) ? p.retainer_date : dayOf(p.status_at || p.updated_at) });
  }

  const { results: files } = await db.prepare("SELECT outcome, outcome_date FROM file_chart WHERE outcome <> '' AND outcome_date <> ''").all<Record<string, string>>();
  const fileKey: Record<string, Key> = { Settled: 'settled', 'Transferred out': 'transferred', 'Closed without monetary settlement': 'noSettlement' };
  for (const f of files) if (fileKey[f.outcome] && isDate(f.outcome_date)) events.push({ key: fileKey[f.outcome], day: f.outcome_date });

  const year = today.slice(0, 4), month = today.slice(0, 7), week = weekStart(today);
  const pastYears = [...new Set(events.map(e => e.day.slice(0, 4)).filter(y => /^\d{4}$/.test(y) && y >= FIRST_YEAR && y < year))].sort().reverse();
  const rows = MEASURES.map(m => {
    const days = events.filter(e => e.key === m.key && e.day && e.day <= today).map(e => e.day);
    return {
      key: m.key, label: m.label, group: m.group,
      today: days.filter(d => d === today).length,
      week: days.filter(d => d >= week).length,
      month: days.filter(d => d.startsWith(month)).length,
      ytd: days.filter(d => d.startsWith(year)).length,
      years: Object.fromEntries(pastYears.map(y => [y, days.filter(d => d.startsWith(y)).length])),
    };
  });
  // Files closed or transferred without a recorded date aren't counted; say how many so they can be filled in.
  const undated = await db.prepare("SELECT COUNT(*) AS n FROM file_chart WHERE section IN ('closed', 'transferred') AND outcome_date = ''").first<{ n: number }>();
  return c.json({ today, weekStart: week, year, pastYears, rows, undatedFiles: undated?.n ?? 0 });
});
