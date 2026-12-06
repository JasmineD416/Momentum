/**
 * Who rings for a call, from the line, the day and the time (ported from the momentum-phone reference, src/routing.js).
 * Pure logic: no network or database, so it can be tested on its own. All shift times are Eastern (America/Toronto).
 */

export type LineKey = 'ontario' | 'alberta';
export const LINE_KEYS: LineKey[] = ['ontario', 'alberta'];

export interface Shift {
  name: string;
  days: number[];                      // 1 = Monday … 7 = Sunday
  start: string;                       // HH:MM, Eastern
  end: string;
  primary: string;                     // person key
  backup: Partial<Record<LineKey, string | null>>;
}

export interface RoutingConfig {
  timezone: string;
  shifts: Shift[];
  holidays: Partial<Record<LineKey, string[]>>;
  /** otherNumbers: more numbers answered as this line (a test number, or a number being ported in). */
  lines: Record<LineKey, { number: string; otherNumbers?: string[] }>;
  directLines: { number: string; person: string }[];
}

export type Route =
  | { mode: 'live'; primary: string; backup: string | null; shift: string }
  | { mode: 'after_hours'; reason: 'closed' | 'holiday' };

/** +1XXXXXXXXXX for North American numbers, whatever format (or SIP address) they arrive in. */
export function normalizeNumber(n: unknown): string {
  if (!n) return '';
  const s = String(n).replace(/^sips?:/i, '').split('@')[0];
  const digits = s.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return digits ? `+${digits}` : '';
}

/** The 10 digits used to match a caller against PNC and client phone numbers ('' when it isn't a North American number). */
export const matchDigits = (e164: string) => (/^\+1\d{10}$/.test(e164) ? e164.slice(2) : '');

const minutesOf = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

/** The local date, weekday (1 = Monday) and minutes past midnight of an instant in a time zone. */
export function localTime(at: Date, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
    .formatToParts(at).map(p => [p.type, p.value]));
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday) + 1;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, weekday, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function identifyLine(config: RoutingConfig, to: string): { kind: 'main'; lineKey: LineKey } | { kind: 'direct'; person: string } | null {
  const n = normalizeNumber(to);
  if (!n) return null;
  for (const key of LINE_KEYS) if (normalizeNumber(config.lines[key]?.number) === n) return { kind: 'main', lineKey: key };
  for (const key of LINE_KEYS) if ((config.lines[key]?.otherNumbers ?? []).some(o => normalizeNumber(o) === n)) return { kind: 'main', lineKey: key };
  for (const d of config.directLines ?? []) if (normalizeNumber(d.number) === n) return { kind: 'direct', person: d.person };
  return null;
}

export function findShift(config: RoutingConfig, at: Date): Shift | null {
  const t = localTime(at, config.timezone);
  return config.shifts.find(s => s.days.includes(t.weekday) && t.minutes >= minutesOf(s.start) && t.minutes < minutesOf(s.end)) ?? null;
}

export const isHoliday = (config: RoutingConfig, lineKey: LineKey, at: Date) => (config.holidays?.[lineKey] ?? []).includes(localTime(at, config.timezone).date);

export function decideRoute(config: RoutingConfig, lineKey: LineKey, at: Date = new Date()): Route {
  if (isHoliday(config, lineKey, at)) return { mode: 'after_hours', reason: 'holiday' };
  const shift = findShift(config, at);
  if (!shift) return { mode: 'after_hours', reason: 'closed' };
  const backup = shift.backup?.[lineKey] ?? null;
  return { mode: 'live', primary: shift.primary, backup: backup && backup !== shift.primary ? backup : null, shift: shift.name };
}

/** A direct line rings its owner during any shift, otherwise goes to that person's voicemail. */
export const decideDirectRoute = (config: RoutingConfig, person: string, at: Date = new Date()) =>
  findShift(config, at) ? { mode: 'live' as const, primary: person } : { mode: 'voicemail' as const };

/** The people to try in order, skipping anyone already on (or ringing with) another call. */
export function ringOrder(route: Extract<Route, { mode: 'live' }>, isBusy: (person: string) => boolean) {
  const order: string[] = [], skipped: string[] = [];
  for (const p of [route.primary, route.backup]) {
    if (!p) continue;
    (isBusy(p) ? skipped : order).push(p);
  }
  return { order, skipped };
}
