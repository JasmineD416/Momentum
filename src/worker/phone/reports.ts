import { addDays, mondayOf, nyInstant, weekdayIndex } from '../../shared/time';
import { providerReady, sendNotice } from '../email/mail';
import type { Env } from '../env';
import { nowIso } from '../util';
import { lineName, type CallRow } from './engine';
import { callTitle, displayNumber } from './intake';
import { localTime, LINE_KEYS } from './routing';
import { loadPhoneSettings, type PhoneSettings } from './settings';

/**
 * Phone numbers for the dashboard and the nightly and weekly emails (ported from the momentum-phone reference,
 * src/reports.js), plus the weekly intake numbers from the PNC tracker. Dates are Eastern (America/Toronto).
 *
 * Emails carry the numbers and each caller's number and name, with a sign-in link. Unlike the reference, they don't
 * include transcripts or a spreadsheet of every call: those stay in Momentum (Phone › Call log, and its CSV download).
 */

type Leg = { call_id: string; agent: string; answered_at: string | null };
type Call = CallRow & { pnc_name?: string | null; client_name?: string | null };

/** Start of a Toronto day, as a UTC ISO time (America/Toronto and America/New_York share their clock rules). */
export const dayStart = (date: string) => nyInstant(date).toISOString();
const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
export const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '—');
export function dur(s: number | null | undefined) {
  if (s === null || s === undefined || Number.isNaN(s)) return '—';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

function flat(calls: Call[]) {
  const live = calls.filter(c => c.route_mode === 'live');
  const answered = live.filter(c => c.outcome === 'answered');
  const talk = answered.map(c => c.talk_seconds).filter((x): x is number => x != null);
  const waits = answered.map(c => c.wait_seconds).filter((x): x is number => x != null);
  return {
    calls: calls.length, live: live.length, answered: answered.length,
    byPrimary: answered.filter(c => c.answered_role === 'primary').length, byBackup: answered.filter(c => c.answered_role === 'backup').length,
    voicemail: calls.filter(c => c.outcome === 'voicemail').length, missed: calls.filter(c => c.outcome === 'missed').length,
    afterHours: calls.filter(c => c.route_mode === 'after_hours').length, ai: calls.filter(c => c.outcome === 'ai').length,
    avgWait: avg(waits), avgTalk: avg(talk), totalTalk: sum(talk),
  };
}

export function summarize(calls: Call[], legs: Leg[], s: Pick<PhoneSettings, 'lines' | 'people'>) {
  const lineKeys = [...new Set([...LINE_KEYS, ...calls.map(c => c.line)])];
  return {
    total: flat(calls),
    byLine: lineKeys.map(key => ({ key, name: lineName(s, key), ...flat(calls.filter(c => c.line === key)) })).filter(l => l.calls > 0 || (LINE_KEYS as string[]).includes(l.key)),
    people: s.people.map(p => {
      const mine = calls.filter(c => c.answered_by === p.key);
      const t = mine.map(c => c.talk_seconds).filter((x): x is number => x != null);
      const myLegs = legs.filter(l => l.agent === p.key);
      return {
        key: p.key, name: p.name, rang: myLegs.length, answered: mine.length, notAnswered: myLegs.filter(l => !l.answered_at).length,
        asBackup: mine.filter(c => c.answered_role === 'backup').length, skippedBusy: calls.filter(c => (c.busy_skipped || '').split(',').includes(p.key)).length,
        totalTalk: sum(t), avgTalk: avg(t), longest: t.length ? Math.max(...t) : null,
      };
    }),
  };
}
export type Summary = ReturnType<typeof summarize>;

export async function loadCalls(env: Env, from: string, to: string) {
  const db = env.DB;
  const [calls, legs] = await Promise.all([
    db.prepare(`SELECT c.*, p.name AS pnc_name, TRIM(cl.first_name || ' ' || cl.last_name) AS client_name FROM calls c LEFT JOIN pncs p ON p.id = c.pnc_id
      LEFT JOIN clients cl ON cl.id = c.client_id WHERE c.started_at >= ? AND c.started_at < ? ORDER BY c.started_at`).bind(from, to).all<Call>(),
    db.prepare('SELECT l.call_id, l.agent, l.answered_at FROM call_legs l JOIN calls c ON c.id = l.call_id WHERE c.started_at >= ? AND c.started_at < ?').bind(from, to).all<Leg>(),
  ]);
  return { calls: calls.results, legs: legs.results };
}

/** One Toronto day's numbers (the dashboard's "Today", and the nightly email). */
export async function daySummary(env: Env, date: string, s?: PhoneSettings) {
  const settings = s ?? (await loadPhoneSettings(env.DB));
  const { calls, legs } = await loadCalls(env, dayStart(date), dayStart(addDays(date, 1)));
  return { date, calls, summary: summarize(calls, legs, settings) };
}

/* ---------------- Intake numbers (weekly) ---------------- */

const DONE = ['Retained', 'Referred', 'Not retained', 'Closed'];
const isBusinessDay = (date: string, holidays: Set<string>) => weekdayIndex(date) < 5 && !holidays.has(date);
/** The end of the next business day after a PNC was added: the deadline for "contacted within 1 business day". */
export function contactDeadline(createdAt: string, holidays: Set<string>) {
  let d = localTime(new Date(createdAt), 'America/Toronto').date;
  do d = addDays(d, 1); while (!isBusinessDay(d, holidays));
  return dayStart(addDays(d, 1));
}

/** The weekly client-intake numbers, from the PNC tracker, for Monday `monday` to the Sunday after. */
export async function intakeMetrics(env: Env, monday: string, s: PhoneSettings, now = new Date()) {
  const db = env.DB, from = dayStart(monday), to = dayStart(addDays(monday, 7)), sunday = addDays(monday, 6);
  const today = localTime(now, 'America/Toronto').date;
  const holidays = new Set([...(s.holidays.ontario ?? [])]);
  const { results: added } = await db.prepare(`SELECT p.id, p.created_at, p.case_type, json_extract(p.data, '$.source') AS source,
      (SELECT MIN(a.at) FROM attempts a WHERE a.pnc_id = p.id AND a.direction = 'out') AS first_attempt
    FROM pncs p WHERE p.created_at >= ? AND p.created_at < ?`).bind(from, to).all<{ id: string; created_at: string; case_type: string; source: string | null; first_attempt: string | null }>();
  let contacted = 0, late = 0, pending = 0;
  for (const p of added) {
    const deadline = contactDeadline(p.created_at, holidays);
    if (p.first_attempt && p.first_attempt <= deadline) contacted++;
    else if (Date.parse(deadline) > now.getTime()) pending++;
    else late++;
  }
  // Follow-ups due this week: dates set on a PNC that fell in the week, unless moved before the day came. Completed: a contact attempt logged by the end of the week.
  const { results: due } = await db.prepare(`SELECT f.pnc_id, f.due_date,
      EXISTS (SELECT 1 FROM attempts a WHERE a.pnc_id = f.pnc_id AND a.direction = 'out' AND a.at >= f.set_at AND a.at < ?) AS done
    FROM pnc_follow_ups f WHERE f.due_date BETWEEN ? AND ?
      AND NOT EXISTS (SELECT 1 FROM pnc_follow_ups g WHERE g.pnc_id = f.pnc_id AND g.set_at > f.set_at AND g.set_at < f.due_date || 'T05:00:00Z')
    GROUP BY f.pnc_id, f.due_date`).bind(to, monday, sunday).all<{ done: number }>();
  const one = async (sql: string, ...b: unknown[]) => Number((await db.prepare(sql).bind(...b).first<number>('n')) ?? 0);
  const marks = DONE.map(() => '?').join(',');
  const [consults, retained, overdue, noNext] = await Promise.all([
    one("SELECT COUNT(DISTINCT pnc_id) AS n FROM pnc_status_history WHERE to_status = 'Consult booked' AND at >= ? AND at < ?", from, to),
    one("SELECT COUNT(DISTINCT pnc_id) AS n FROM pnc_status_history WHERE to_status = 'Retained' AND at >= ? AND at < ?", from, to),
    one(`SELECT COUNT(*) AS n FROM pncs WHERE follow_up <> '' AND follow_up < ? AND status NOT IN (${marks})`, today, ...DONE),
    one(`SELECT COUNT(*) AS n FROM pncs WHERE TRIM(next_action) = '' AND status NOT IN (${marks})`, ...DONE),
  ]);
  const count = (keyOf: (p: (typeof added)[number]) => string) => {
    const m = new Map<string, number>();
    for (const p of added) m.set(keyOf(p), (m.get(keyOf(p)) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  };
  const historySince = await db.prepare("SELECT applied_at FROM d1_migrations WHERE name = '0022_phone_reports.sql'").first<string>('applied_at');
  return {
    newPncs: added.length, contacted, late, pending,
    followUpsDue: due.length, followUpsDone: due.filter(d => d.done).length, overdue,
    consults, retained, conversion: pct(retained, added.length), noNextAction: noNext,
    byCaseType: count(p => p.case_type || 'Not recorded'), bySource: count(p => p.source || 'Not recorded'),
    /** Status changes and follow-up dates are only known from when Phase 3 went live. */
    historySince: historySince ? String(historySince).slice(0, 10) : null,
  };
}
export type Intake = Awaited<ReturnType<typeof intakeMetrics>>;

/* ---------------- Email HTML ---------------- */

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
const ST = {
  table: 'border-collapse:collapse;font-family:Arial,sans-serif;font-size:13px;margin:6px 0 18px',
  th: 'background:#4a1f61;color:#fff;padding:6px 8px;text-align:left;border:1px solid #4a1f61',
  td: 'padding:5px 8px;border:1px solid #ddd6e3', h: 'font-family:Arial,sans-serif;color:#4a1f61;margin:18px 0 4px',
};
const table = (head: string[], rows: unknown[][]) => `<table style="${ST.table}"><tr>${head.map(h => `<th style="${ST.th}">${esc(h)}</th>`).join('')}</tr>${rows.map(r => `<tr>${r.map(c => `<td style="${ST.td}">${esc(c)}</td>`).join('')}</tr>`).join('')}</table>`;
const h3 = (t: string) => `<h3 style="${ST.h}">${esc(t)}</h3>`;
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-CA', { timeZone: 'America/Toronto', hour: 'numeric', minute: '2-digit' });
const longDate = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-CA', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const shortDate = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-CA', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });

function headline(t: Summary['total']) {
  const box = (label: string, value: unknown, sub = '') => `<td style="padding:10px 14px;border:1px solid #ddd6e3;font-family:Arial,sans-serif;text-align:center">
    <div style="font-size:22px;font-weight:bold;color:#4a1f61">${esc(value)}</div><div style="font-size:12px;color:#555">${esc(label)}</div>${sub ? `<div style="font-size:11px;color:#888">${esc(sub)}</div>` : ''}</td>`;
  return `<table style="border-collapse:collapse;margin:8px 0 14px"><tr>${box('Total calls', t.calls)}${box('Answered live', t.answered, `${pct(t.answered, t.live)} of business-hours calls`)}${box('Voicemail', t.voicemail)}${box('Missed (hung up)', t.missed)}${box('After hours', t.afterHours, `${t.ai} handled by AI agent`)}${box('Avg time on call', dur(t.avgTalk))}</tr></table>`;
}
export const LINE_HEAD = ['Line', 'Calls', 'Business-hours', 'Answered live', 'By primary', 'By backup', 'Voicemail', 'Missed', 'Answer rate', 'Avg wait', 'Avg talk', 'Total talk', 'After hours'];
export const lineRow = (l: Summary['byLine'][number]) => [l.name, l.calls, l.live, l.answered, l.byPrimary, l.byBackup, l.voicemail, l.missed, pct(l.answered, l.live), dur(l.avgWait), dur(l.avgTalk), dur(l.totalTalk), l.afterHours];
export const PEOPLE_HEAD = ['Person', 'Times rung', 'Answered', 'Rang, not answered', 'Answered as backup', 'Skipped (on a call)', 'Total talk', 'Avg talk', 'Longest call'];
export const personRow = (p: Summary['people'][number]) => [p.name, p.rang, p.answered, p.notAnswered, p.asBackup, p.skippedBusy, dur(p.totalTalk), dur(p.avgTalk), dur(p.longest)];

export function outcomeLabel(c: Call, s: Pick<PhoneSettings, 'people'>) {
  const who = s.people.find(p => p.key === c.answered_by)?.name ?? c.answered_by;
  return ({ answered: `Answered by ${who}${c.answered_role === 'backup' ? ' (backup)' : ''}`, voicemail: 'Voicemail', missed: 'Missed: hung up', ai: 'AI agent (after hours)' } as Record<string, string>)[c.outcome ?? ''] ?? 'In progress';
}
const who = (c: Call) => (c.pnc_name || c.client_name ? `${displayNumber(c.from_number) || 'Blocked'} (${c.pnc_name || c.client_name})` : displayNumber(c.from_number) || 'Blocked');
const footer = (env: Env, note: string) => `<p style="color:#888;font-size:12px">${esc(note)} Voicemails, transcripts, AI-agent messages and the full call log (with a spreadsheet download for administrators) are in Momentum: <a href="${esc(`${(env.PUBLIC_BASE_URL || '').replace(/\/$/, '')}/#/phone`)}">Phone</a> (sign-in required).</p>`;

export async function buildNightly(env: Env, date: string) {
  const s = await loadPhoneSettings(env.DB);
  const { calls, summary: x } = await daySummary(env, date, s);
  const callBack = calls.filter(c => c.outcome === 'missed' || c.outcome === 'voicemail');
  const html = `<div style="font-family:Arial,sans-serif;color:#222">
    <h2 style="${ST.h}">${esc(s.firmName)}: daily call log</h2><div style="color:#555">${esc(longDate(date))} (Eastern time)</div>
    ${headline(x.total)}
    ${h3('By line')}${table(LINE_HEAD, x.byLine.map(lineRow))}
    ${h3('By person')}${table(PEOPLE_HEAD, x.people.map(personRow))}
    ${h3(`Calls that need a call back (${callBack.length})`)}
    ${callBack.length ? table(['Time', 'Line', 'Caller', 'Result', 'Voicemail length'], callBack.map(c => [time(c.started_at), lineName(s, c.line), who(c), c.outcome === 'voicemail' ? 'Voicemail' : 'Hung up, no message', dur(c.voicemail_seconds)])) : '<p>None: every caller reached a person or the AI agent.</p>'}
    ${h3(`Every call (${calls.length})`)}
    ${calls.length ? table(['Time', 'Line', 'Caller', 'Result', 'Wait', 'Length'], calls.map(c => [time(c.started_at), lineName(s, c.line), who(c), outcomeLabel(c, s), dur(c.wait_seconds), dur(c.outcome === 'voicemail' ? c.voicemail_seconds : c.talk_seconds)])) : '<p>No calls today.</p>'}
    ${footer(env, 'Answer rate counts calls during staffed hours only.')}</div>`;
  const t = x.total;
  return { subject: `${s.firmName} calls, ${shortDate(date)}: ${t.calls} calls, ${pct(t.answered, t.live)} answered live, ${t.missed} missed`, html, summary: x, settings: s };
}

export async function buildWeekly(env: Env, monday: string, now = new Date()) {
  const s = await loadPhoneSettings(env.DB);
  const prevMonday = addDays(monday, -7);
  const [cur, prev, intake] = await Promise.all([loadCalls(env, dayStart(monday), dayStart(addDays(monday, 7))), loadCalls(env, dayStart(prevMonday), dayStart(monday)), intakeMetrics(env, monday, s, now)]);
  const x = summarize(cur.calls, cur.legs, s), p = summarize(prev.calls, prev.legs, s);
  const change = (a: number, b: number) => (b ? `${a >= b ? '▲' : '▼'} ${Math.abs(Math.round(((a - b) / b) * 100))}%` : '—');
  const rate = (t: Summary['total']) => (t.live ? Math.round((t.answered / t.live) * 100) : null);
  const r1 = rate(x.total), r0 = rate(p.total);
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = addDays(monday, i);
    const f = flat(cur.calls.filter(c => localTime(new Date(c.started_at), 'America/Toronto').date === d));
    return [shortDate(d), f.calls, f.answered, pct(f.answered, f.live), f.voicemail, f.missed, f.afterHours, dur(f.avgTalk)];
  });
  const i = intake;
  const intakeRows: unknown[][] = [
    ['New PNCs', i.newPncs],
    ['Contacted within 1 business day', `${i.contacted} of ${i.newPncs} (${pct(i.contacted, i.newPncs - i.pending)})${i.pending ? `; ${i.pending} not due yet` : ''}`],
    ['Follow-ups due this week', i.followUpsDue], ['Follow-ups completed', `${i.followUpsDone} of ${i.followUpsDue} (${pct(i.followUpsDone, i.followUpsDue)})`],
    ['Follow-ups overdue now', i.overdue], ['Consults booked', i.consults], ['Retained (signed)', i.retained],
    ['Conversion rate (retained ÷ new)', i.conversion], ['Open PNCs with no next action', i.noNextAction],
  ];
  const html = `<div style="font-family:Arial,sans-serif;color:#222">
    <h2 style="${ST.h}">${esc(s.firmName)}: weekly numbers</h2><div style="color:#555">Week of ${esc(longDate(monday))} to ${esc(longDate(addDays(monday, 6)))}</div>
    ${headline(x.total)}
    ${h3('Compared with the week before')}
    ${table(['Measure', 'This week', 'Last week', 'Change'], [
      ['Total calls', x.total.calls, p.total.calls, change(x.total.calls, p.total.calls)],
      ['Answered live', x.total.answered, p.total.answered, change(x.total.answered, p.total.answered)],
      ['Answer rate (staffed hours)', r1 === null ? '—' : `${r1}%`, r0 === null ? '—' : `${r0}%`, r1 !== null && r0 !== null ? `${r1 - r0 >= 0 ? '+' : ''}${r1 - r0} pts` : '—'],
      ['Voicemails', x.total.voicemail, p.total.voicemail, change(x.total.voicemail, p.total.voicemail)],
      ['Missed (hung up)', x.total.missed, p.total.missed, change(x.total.missed, p.total.missed)],
      ['After-hours calls', x.total.afterHours, p.total.afterHours, change(x.total.afterHours, p.total.afterHours)],
      ['Total time on calls', dur(x.total.totalTalk), dur(p.total.totalTalk), change(x.total.totalTalk, p.total.totalTalk)],
    ])}
    ${h3('Client intake (PNC tracker)')}${table(['Measure', 'This week'], intakeRows)}
    ${i.newPncs ? `${table(['Case type', 'New PNCs'], i.byCaseType)}${table(['How they found the firm', 'New PNCs'], i.bySource)}` : ''}
    ${i.historySince && i.historySince > monday ? `<p style="color:#8a5a00;font-size:12px">Status changes and follow-up dates are recorded from ${esc(longDate(i.historySince))}, so consults booked, retained and follow-ups before then aren’t counted.</p>` : ''}
    ${h3('Day by day')}${table(['Day', 'Calls', 'Answered', 'Answer rate', 'Voicemail', 'Missed', 'After hours', 'Avg talk'], days)}
    ${h3('By line')}${table(LINE_HEAD, x.byLine.map(lineRow))}
    ${h3('By person')}${table(PEOPLE_HEAD, x.people.map(personRow))}
    ${footer(env, '')}</div>`;
  return { subject: `${s.firmName} weekly numbers, week of ${shortDate(monday)}: ${x.total.calls} calls, ${pct(x.total.answered, x.total.live)} answered live, ${i.newPncs} new PNCs`, html, summary: x, intake, settings: s };
}

const toText = (html: string) => html.replace(/<\/(tr|p|h2|h3|div)>/g, '\n').replace(/<\/t[dh]>/g, '\t').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/\n\s*\n+/g, '\n\n').trim();

/** Sends a built report to the report recipients. Returns '' when sent, or why not. */
export async function sendReport(env: Env, r: { subject: string; html: string; settings: PhoneSettings }) {
  const s = r.settings;
  const to = [...new Set(s.reportEmails.map(e => e.toLowerCase()))];
  const fromEmail = s.notifyFromEmail || (env.EMAIL_PROVIDER === 'log' ? 'phones@example.test' : '');
  if (!to.length) return 'No report recipients in Phone settings.';
  if (!providerReady(env)) return 'Email sending isn’t configured.';
  if (!fromEmail) return 'Set the sender address in Phone settings.';
  const errors: string[] = [];
  for (const addr of to) {
    try { const res = await sendNotice(env, { fromName: s.notifyFromName || 'Momentum Phones', fromEmail, to: addr, subject: r.subject.slice(0, 250), html: r.html, text: toText(r.html) }); if (!res.ok) errors.push(`${addr}: ${res.error}`); }
    catch (e) { errors.push(`${addr}: ${(e as Error).message}`); }
  }
  return errors.join('; ');
}

const minutesOf = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

/** Once a minute: send tonight's call log after its time, and the weekly numbers on their day. Each is sent once. */
export async function runPhoneReports(env: Env, now = new Date()) {
  const db = env.DB;
  const s = await loadPhoneSettings(db);
  if (!s.reportEmails.length) return 0;
  const t = localTime(now, 'America/Toronto');
  const due: { kind: 'nightly' | 'weekly'; period: string }[] = [];
  if (s.nightlyReport && t.minutes >= minutesOf(s.nightlyTime)) due.push({ kind: 'nightly', period: t.date });
  if (s.weeklyReport && t.weekday === s.weeklyDay && t.minutes >= minutesOf(s.weeklyTime)) due.push({ kind: 'weekly', period: addDays(mondayOf(t.date), -7) });
  let sent = 0;
  for (const d of due) {
    const claim = await db.prepare('INSERT OR IGNORE INTO phone_reports_sent (kind, period, sent_at) VALUES (?, ?, ?)').bind(d.kind, d.period, nowIso()).run();
    if (!claim.meta.changes) continue;
    try {
      const r = d.kind === 'nightly' ? await buildNightly(env, d.period) : await buildWeekly(env, d.period, now);
      const err = await sendReport(env, r);
      if (err) await db.prepare("UPDATE phone_reports_sent SET status = 'Failed', error = ? WHERE kind = ? AND period = ?").bind(err.slice(0, 1000), d.kind, d.period).run();
      else sent++;
    } catch (e) {
      await db.prepare("UPDATE phone_reports_sent SET status = 'Failed', error = ? WHERE kind = ? AND period = ?").bind(String((e as Error).message).slice(0, 1000), d.kind, d.period).run();
    }
  }
  return sent;
}
