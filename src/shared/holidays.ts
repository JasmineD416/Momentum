/**
 * Statutory (general) holidays in Canada: federal (Canada Labour Code) and each province's and territory's employment
 * standards law. Calculated for any year, so nothing needs entering each year. Shown on the actual date: when a holiday
 * falls on a weekend, the day off may move to a weekday under each jurisdiction's own rules.
 *
 * Checked December 2026. Notes: Manitoba made Orange Shirt Day (September 30) a general holiday from December 2023.
 * Ontario's August Civic Holiday, Easter Monday and Alberta's Heritage Day are widely observed but not statutory, so
 * they are left out.
 */
export const JURISDICTIONS = ['Federal', 'AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'ON', 'PE', 'QC', 'SK', 'NT', 'NU', 'YT'] as const;
type J = (typeof JURISDICTIONS)[number];
export type Holiday = { date: string; name: string; where: J[] };

const ALL = [...JURISDICTIONS];
const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
/** The nth Monday of a month (n = 1..4). */
function nthMonday(y: number, m: number, n: number) {
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  return iso(y, m, 1 + ((8 - first) % 7) + (n - 1) * 7);
}
/** Easter Sunday (Gregorian, anonymous algorithm). */
function easter(y: number) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return Date.UTC(y, month - 1, day);
}
const fromMs = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** Victoria Day: the Monday before May 25. */
function victoriaDay(y: number) {
  const d24 = new Date(Date.UTC(y, 4, 24)), back = (d24.getUTCDay() + 6) % 7;
  return fromMs(d24.getTime() - back * 86400000);
}

export function canadianHolidays(y: number): Holiday[] {
  const feb3 = nthMonday(y, 2, 3), aug1 = nthMonday(y, 8, 1);
  return [
    { date: iso(y, 1, 1), name: 'New Year’s Day', where: ALL },
    { date: feb3, name: 'Family Day', where: ['AB', 'BC', 'NB', 'ON', 'SK'] },
    { date: feb3, name: 'Louis Riel Day', where: ['MB'] },
    { date: feb3, name: 'Islander Day', where: ['PE'] },
    { date: feb3, name: 'Heritage Day', where: ['NS'] },
    { date: fromMs(easter(y) - 2 * 86400000), name: 'Good Friday', where: ALL },
    { date: victoriaDay(y), name: 'Victoria Day', where: ['Federal', 'AB', 'BC', 'MB', 'ON', 'SK', 'NT', 'NU', 'YT'] },
    { date: victoriaDay(y), name: 'National Patriots’ Day', where: ['QC'] },
    { date: iso(y, 6, 21), name: 'National Indigenous Peoples Day', where: ['NT', 'YT'] },
    { date: iso(y, 6, 24), name: 'Fête nationale (St-Jean-Baptiste)', where: ['QC'] },
    { date: iso(y, 7, 1), name: 'Canada Day', where: ALL },
    { date: iso(y, 7, 9), name: 'Nunavut Day', where: ['NU'] },
    { date: aug1, name: 'British Columbia Day', where: ['BC'] },
    { date: aug1, name: 'New Brunswick Day', where: ['NB'] },
    { date: aug1, name: 'Saskatchewan Day', where: ['SK'] },
    { date: aug1, name: 'Civic Holiday', where: ['NT', 'NU'] },
    { date: nthMonday(y, 8, 3), name: 'Discovery Day', where: ['YT'] },
    { date: nthMonday(y, 9, 1), name: 'Labour Day', where: ALL },
    ...(y >= 2021 ? [{ date: iso(y, 9, 30), name: 'National Day for Truth and Reconciliation', where: ['Federal', 'BC', 'MB', 'PE', 'NT', 'NU', 'YT'] as J[] }] : []),
    { date: nthMonday(y, 10, 2), name: 'Thanksgiving', where: ['Federal', 'AB', 'BC', 'MB', 'ON', 'QC', 'SK', 'NT', 'NU', 'YT'] },
    { date: iso(y, 11, 11), name: 'Remembrance Day', where: ['Federal', 'AB', 'BC', 'NB', 'NL', 'NS', 'PE', 'SK', 'NT', 'NU', 'YT'] },
    { date: iso(y, 12, 25), name: 'Christmas Day', where: ALL },
    { date: iso(y, 12, 26), name: 'Boxing Day', where: ['Federal', 'ON'] },
  ];
}

/** "Everywhere in Canada", a short list ("AB, ON"), or for most places "everywhere except MB, ON, QC". */
export function whereText(where: readonly string[]) {
  if (where.length === JURISDICTIONS.length) return 'all of Canada';
  if (where.length >= 9) return `not ${JURISDICTIONS.filter(j => !where.includes(j)).join(', ')}`;
  return where.join(', ');
}

/** Holidays between two dates (inclusive, YYYY-MM-DD). */
export function holidaysBetween(from: string, to: string) {
  const out: Holiday[] = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) out.push(...canadianHolidays(y).filter(h => h.date >= from && h.date <= to));
  return out;
}

/**
 * United States federal holidays (5 U.S.C. 6103). Shown on the actual date: when one falls on a Saturday the federal day
 * off is the Friday before, and on a Sunday the Monday after.
 */
export function usHolidays(y: number): { date: string; name: string }[] {
  const nth = (m: number, weekday: number, n: number) => {
    const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
    return iso(y, m, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7);
  };
  const lastMondayOfMay = () => { const d31 = new Date(Date.UTC(y, 4, 31)), back = (d31.getUTCDay() + 6) % 7; return fromMs(d31.getTime() - back * 86400000); };
  return [
    { date: iso(y, 1, 1), name: 'New Year’s Day' },
    { date: nth(1, 1, 3), name: 'Martin Luther King Jr. Day' },
    { date: nth(2, 1, 3), name: 'Washington’s Birthday (Presidents Day)' },
    { date: lastMondayOfMay(), name: 'Memorial Day' },
    ...(y >= 2021 ? [{ date: iso(y, 6, 19), name: 'Juneteenth' }] : []),
    { date: iso(y, 7, 4), name: 'Independence Day' },
    { date: nth(9, 1, 1), name: 'Labor Day' },
    { date: nth(10, 1, 2), name: 'Columbus Day' },
    { date: iso(y, 11, 11), name: 'Veterans Day' },
    { date: nth(11, 4, 4), name: 'Thanksgiving Day' },
    { date: iso(y, 12, 25), name: 'Christmas Day' },
  ];
}

/** US federal holidays between two dates (inclusive, YYYY-MM-DD). */
export function usHolidaysBetween(from: string, to: string) {
  const out: { date: string; name: string }[] = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) out.push(...usHolidays(y).filter(h => h.date >= from && h.date <= to));
  return out;
}
