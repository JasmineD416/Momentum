import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { getCall, lineName, logAttempt } from '../phone/engine';
import { DEFAULT_PHONE_SETTINGS, loadPhoneSettings, phoneSettingsInput } from '../phone/settings';
import { callsNeedingCallBack, displayNumber } from '../phone/intake';
import { buildNightly, buildWeekly, dayStart, daySummary, sendReport } from '../phone/reports';
import { localTime, normalizeNumber } from '../phone/routing';
import { callingReady, fromNumberFor, getOutbound, placeCall, staffCell } from '../phone/outbound';
import { isAdmin, requireAdmin, requireFirm } from '../policy';
import { addDays, mondayOf } from '../../shared/time';
import { assertUpdated, audit, body, csvCell, fail, nowIso, rowsToApi } from '../util';

/**
 * Phone system, signed in. Call records, recordings and transcripts are confidential client information:
 * JD Law staff only. Settings (who answers when, lines, holidays, SIP usernames) are for administrators.
 */
export const phone = new Hono<AppEnv>();
phone.use('*', async (c, next) => { requireFirm(c); await next(); });

const SIP = z.string().trim().max(64).regex(/^[A-Za-z0-9._-]*$/, 'SIP usernames use letters, numbers, dots, dashes and underscores only.');

phone.get('/settings', async c => {
  requireAdmin(c);
  const db = c.env.DB;
  const s = await loadPhoneSettings(db);
  const { results } = await db.prepare(`SELECT id, name, sip_username FROM members WHERE active = 1 AND (role = 'Owner' OR EXISTS (SELECT 1 FROM json_each(divisions) WHERE value = 'jdco')) ORDER BY name`).all();
  return c.json({
    settings: s, defaults: DEFAULT_PHONE_SETTINGS, staff: rowsToApi(results),
    setup: { webhookToken: (c.env.PHONE_WEBHOOK_TOKEN || '').length >= 32, signingKey: !!c.env.TELNYX_PUBLIC_KEY, apiKey: !!c.env.TELNYX_API_KEY, twilio: !!(c.env.TWILIO_ACCOUNT_SID && c.env.TWILIO_AUTH_TOKEN), baseUrl: (c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin).replace(/\/$/, '') },
  });
});

phone.put('/settings', async c => {
  const m = requireAdmin(c);
  const v = await body(c, z.object({ settings: phoneSettingsInput, sipUsernames: z.record(z.string(), SIP).default({}), rev: z.number().int().min(0) }));
  const db = c.env.DB, t = nowIso();
  // People must be active JD Law staff (or the Owner).
  for (const p of v.settings.people) if (p.memberId) {
    const ok = await db.prepare(`SELECT 1 FROM members WHERE id = ? AND active = 1 AND (role = 'Owner' OR EXISTS (SELECT 1 FROM json_each(divisions) WHERE value = 'jdco'))`).bind(p.memberId).first();
    if (!ok) fail(400, `${p.name}: choose an active JD Law staff member.`);
  }
  const sips = Object.entries(v.sipUsernames).filter(([, u]) => u);
  if (new Set(sips.map(([, u]) => u.toLowerCase())).size !== sips.length) fail(400, 'Each person needs a different SIP username.');
  const data = JSON.stringify(v.settings);
  const stmts = [v.rev === 0
    ? db.prepare('INSERT OR IGNORE INTO phone_settings (id, data, updated_by, updated_at) VALUES (1, ?, ?, ?)').bind(data, m.id, t)
    : db.prepare('UPDATE phone_settings SET data = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = 1 AND rev = ?').bind(data, m.id, t, v.rev)];
  for (const [id, u] of Object.entries(v.sipUsernames)) stmts.push(db.prepare('UPDATE members SET sip_username = ? WHERE id = ?').bind(u, id));
  const [r] = await db.batch(stmts);
  assertUpdated(r, 'Phone settings');
  await audit(c, 'Updated phone settings', 'Phone system', 'firm');
  return c.json({ ok: true });
});

const CALL_COLS = `c.id, c.number, c.line, c.from_number, c.to_number, c.started_at, c.ended_at, c.route_mode, c.shift, c.outcome, c.answered_by, c.answered_role,
  c.wait_seconds, c.talk_seconds, c.busy_skipped, c.voicemail_box, c.voicemail_seconds, c.recording_status, c.transcript, c.ai_message, c.pnc_id, c.client_id, c.caller_name, c.pnc_created, c.handled_at, hm.name AS handled_name,
  am.name AS answered_name, p.name AS pnc_name, TRIM(cl.first_name || ' ' || cl.last_name) AS client_name, (r.call_id IS NOT NULL) AS has_recording`;
const CALL_JOINS = `FROM calls c LEFT JOIN members am ON am.id = c.answered_member_id LEFT JOIN pncs p ON p.id = c.pnc_id
  LEFT JOIN clients cl ON cl.id = c.client_id LEFT JOIN call_recordings r ON r.call_id = c.id LEFT JOIN members hm ON hm.id = c.handled_by`;

async function callOut(c: { env: AppEnv['Bindings'] }, rows: Record<string, unknown>[]) {
  const s = await loadPhoneSettings(c.env.DB);
  return rowsToApi<Record<string, unknown>>(rows).map(r => ({
    ...r, lineName: lineName(s, String(r.line)), hasRecording: !!r.hasRecording, pncCreated: !!r.pncCreated,
    aiMessage: r.aiMessage ? JSON.parse(String(r.aiMessage)) : null,
  }));
}

phone.get('/calls', async c => {
  const pncId = c.req.query('pncId'), clientId = c.req.query('clientId');
  const where = pncId ? 'WHERE c.pnc_id = ?' : clientId ? 'WHERE c.client_id = ?' : '';
  const st = c.env.DB.prepare(`SELECT ${CALL_COLS} ${CALL_JOINS} ${where} ORDER BY c.started_at DESC LIMIT 200`);
  const { results } = await (pncId || clientId ? st.bind(pncId || clientId) : st).all();
  return c.json({ calls: await callOut(c, results) });
});

phone.get('/calls/:id', async c => {
  const db = c.env.DB, id = c.req.param('id');
  const row = await db.prepare(`SELECT ${CALL_COLS} ${CALL_JOINS} WHERE c.id = ?`).bind(id).first<Record<string, unknown>>();
  if (!row) fail(404, 'Call not found.');
  const { results } = await db.prepare('SELECT l.agent, l.role, l.started_at, l.answered_at, l.ended_at, l.result, m.name AS member_name FROM call_legs l LEFT JOIN members m ON m.id = l.member_id WHERE l.call_id = ? ORDER BY l.id').bind(id).all();
  return c.json({ call: (await callOut(c, [row!]))[0], legs: rowsToApi(results) });
});

/** The voicemail audio, played inside Momentum. Each play is logged. */
phone.get('/calls/:id/recording', async c => {
  const db = c.env.DB, id = c.req.param('id');
  const r = await db.prepare('SELECT r.content_type, r.data, c.from_number FROM call_recordings r JOIN calls c ON c.id = r.call_id WHERE r.call_id = ?').bind(id).first<{ content_type: string; data: Uint8Array; from_number: string }>();
  if (!r) fail(404, 'No voicemail saved for this call.');
  if (!c.req.header('range')) await audit(c, 'Played voicemail', `Call from ${r!.from_number || 'unknown number'}`, 'firm');
  return new Response(r!.data, { headers: { 'content-type': r!.content_type, 'content-length': String(r!.data.length), 'cache-control': 'no-store', 'content-disposition': 'inline', 'accept-ranges': 'none' } });
});

/** Answered calls (and after-hours calls with no message) from numbers that match no PNC or client, from the last 60 days. Staff decide: Create PNC, or dismiss. */
phone.get('/unmatched', async c => {
  const since = new Date(Date.now() - 60 * 86400_000).toISOString();
  const { results } = await c.env.DB.prepare(`SELECT ${CALL_COLS} ${CALL_JOINS} WHERE c.pnc_id IS NULL AND c.client_id IS NULL AND c.ended_at IS NOT NULL AND c.unmatched_dismissed_at IS NULL
    AND c.started_at > ? ORDER BY c.started_at DESC LIMIT 100`).bind(since).all();
  return c.json({ calls: await callOut(c, results) });
});

phone.post('/calls/:id/dismiss', async c => {
  const m = c.get('member'), id = c.req.param('id');
  const r = await c.env.DB.prepare('UPDATE calls SET unmatched_dismissed_at = ?, unmatched_dismissed_by = ? WHERE id = ? AND unmatched_dismissed_at IS NULL').bind(nowIso(), m.id, id).run();
  if (!r.meta.changes) fail(404, 'Call not found.');
  await audit(c, 'Dismissed unmatched call', `Call ${id}`, 'firm');
  return c.json({ ok: true });
});

/** A missed call, voicemail or AI message has been dealt with (called back, or no call back needed). */
phone.post('/calls/:id/handled', async c => {
  const v = await body(c, z.object({ handled: z.boolean().default(true) }));
  const m = c.get('member'), id = c.req.param('id');
  const r = await c.env.DB.prepare('UPDATE calls SET handled_at = ?, handled_by = ? WHERE id = ?').bind(v.handled ? nowIso() : null, v.handled ? m.id : null, id).run();
  if (!r.meta.changes) fail(404, 'Call not found.');
  await audit(c, v.handled ? 'Marked call handled' : 'Marked call not handled', `Call ${id}`, 'firm');
  return c.json({ ok: true });
});

/** Link a call to a different PNC or client (or none), e.g. when a caller used someone else's phone. */
phone.post('/calls/:id/link', async c => {
  const v = await body(c, z.object({ pncId: z.string().nullable().default(null), clientId: z.string().nullable().default(null) }));
  const db = c.env.DB, id = c.req.param('id');
  if (!(await db.prepare('SELECT 1 FROM calls WHERE id = ?').bind(id).first())) fail(404, 'Call not found.');
  if (v.pncId && !(await db.prepare('SELECT 1 FROM pncs WHERE id = ?').bind(v.pncId).first())) fail(400, 'PNC not found.');
  if (v.clientId && !(await db.prepare('SELECT 1 FROM clients WHERE id = ?').bind(v.clientId).first())) fail(400, 'Client not found.');
  await db.batch([
    db.prepare('UPDATE calls SET pnc_id = ?, client_id = ? WHERE id = ?').bind(v.pncId, v.clientId, id),
    db.prepare('DELETE FROM attempts WHERE call_id = ?').bind(id),
  ]);
  const sid = await db.prepare('SELECT call_sid FROM calls WHERE id = ?').bind(id).first<string>('call_sid');
  const call = await getCall(c.env, sid!);
  if (call) await logAttempt(c.env, call);
  await audit(c, 'Linked call', `Call ${id}`, 'firm');
  return c.json({ ok: true });
});


/* ---------------- Phone page: today, needs a call back, the call log ---------------- */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const dateParam = (v: string | undefined, fallback: string) => (v && DATE.test(v) && !Number.isNaN(Date.parse(v)) ? v : fallback);
const torontoToday = () => localTime(new Date(), 'America/Toronto').date;

phone.get('/summary', async c => {
  const date = dateParam(c.req.query('date'), torontoToday());
  const s = await loadPhoneSettings(c.env.DB);
  const { summary } = await daySummary(c.env, date, s);
  const ids = (await callsNeedingCallBack(c.env, 100)).map(r => r.id);
  const { results } = ids.length
    ? await c.env.DB.prepare(`SELECT ${CALL_COLS} ${CALL_JOINS} WHERE c.id IN (${ids.map(() => '?').join(',')}) ORDER BY c.started_at DESC`).bind(...ids).all()
    : { results: [] as Record<string, unknown>[] };
  return c.json({ date, summary, needsCallBack: await callOut(c, results) });
});

const OUTCOMES = ['answered', 'voicemail', 'missed', 'ai'];
function logQuery(query: (k: string) => string | undefined) {
  const to = dateParam(query('to'), torontoToday()), from = dateParam(query('from'), addDays(to, -30));
  const where = ['c.started_at >= ?', 'c.started_at < ?'], args: unknown[] = [dayStart(from), dayStart(addDays(to, 1))];
  const outcome = query('outcome'), line = query('line'), q = (query('q') || '').trim().slice(0, 100);
  if (outcome && OUTCOMES.includes(outcome)) { where.push('c.outcome = ?'); args.push(outcome); }
  if (line && /^[a-z0-9_-]{1,40}$/.test(line)) { where.push('c.line = ?'); args.push(line); }
  if (q) {
    const digits = q.replace(/\D/g, ''), like = `%${q.replace(/[\\%_]/g, ch => `\\${ch}`)}%`;
    const cols = ['p.name', "TRIM(cl.first_name || ' ' || cl.last_name)", 'c.caller_name', 'c.transcript', 'c.ai_message'];
    const parts = cols.map(col => `${col} LIKE ? ESCAPE '\\'`);
    args.push(...cols.map(() => like));
    if (digits.length >= 3) { parts.push('c.from_number LIKE ?'); args.push(`%${digits}%`); }
    where.push(`(${parts.join(' OR ')})`);
  }
  return { from, to, sql: `WHERE ${where.join(' AND ')}`, args };
}

phone.get('/log', async c => {
  const { from, to, sql, args } = logQuery(k => c.req.query(k));
  const { results } = await c.env.DB.prepare(`SELECT ${CALL_COLS} ${CALL_JOINS} ${sql} ORDER BY c.started_at DESC LIMIT 501`).bind(...args).all();
  return c.json({ from, to, calls: await callOut(c, results.slice(0, 500)), more: results.length > 500 });
});

/** The call log as a spreadsheet, for administrators. No transcripts or messages. Each download is logged. */
phone.get('/log.csv', async c => {
  requireAdmin(c);
  const { from, to, sql, args } = logQuery(k => c.req.query(k));
  const { results } = await c.env.DB.prepare(`SELECT ${CALL_COLS} ${CALL_JOINS} ${sql} ORDER BY c.started_at LIMIT 20000`).bind(...args).all();
  const s = await loadPhoneSettings(c.env.DB);
  const rows = (await callOut(c, results)) as Record<string, any>[];
  const t = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-CA', { timeZone: 'America/Toronto', hour12: false }) : '');
  const result = (r: Record<string, any>) => ({ answered: 'Answered', voicemail: 'Voicemail', missed: 'Missed: hung up', ai: 'AI agent' } as Record<string, string>)[r.outcome] ?? 'In progress';
  const lines = [['Started (Eastern)', 'Line', 'From', 'Caller', 'PNC / client', 'Result', 'Answered by', 'Role', 'Wait (s)', 'Talk (s)', 'Voicemail (s)', 'Skipped (on a call)', 'Handled'],
    ...rows.map(r => [t(r.startedAt), r.lineName, displayNumber(r.fromNumber || '') || 'Blocked', r.callerName || '', r.pncName || r.clientName || '', result(r),
      r.answeredName || s.people.find(p => p.key === r.answeredBy)?.name || '', r.answeredRole || '', r.waitSeconds ?? '', r.talkSeconds ?? '', r.voicemailSeconds ?? '', r.busySkipped || '', t(r.handledAt)])];
  await audit(c, 'Downloaded call log', `Calls ${from} to ${to}`, 'firm');
  return new Response('﻿' + lines.map(l => l.map(csvCell).join(',')).join('\r\n'), {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="calls-${from}-to-${to}.csv"`, 'cache-control': 'no-store' },
  });
});

/* ---------------- Nightly and weekly emails ---------------- */

const reportInput = z.object({ kind: z.enum(['nightly', 'weekly']), period: z.string().regex(DATE, 'must be a date (YYYY-MM-DD)').optional() });
/** Nightly: that day (default today). Weekly: the Monday-to-Sunday week containing the date (default last week). */
function buildFor(env: AppEnv['Bindings'], kind: 'nightly' | 'weekly', period?: string) {
  const today = torontoToday();
  return kind === 'nightly' ? buildNightly(env, period ?? today) : buildWeekly(env, mondayOf(period ?? addDays(today, -7)));
}
const escHtml = (v: string) => v.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);

phone.get('/reports/preview', async c => {
  requireAdmin(c);
  const v = reportInput.safeParse({ kind: c.req.query('kind'), period: c.req.query('period') || undefined });
  if (!v.success) fail(400, 'Choose nightly or weekly, and a date.');
  const r = await buildFor(c.env, v.data!.kind, v.data!.period);
  return new Response(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escHtml(r.subject)}</title></head><body style="margin:20px">
    <p style="font-family:Arial,sans-serif;color:#555;font-size:13px">Preview. Subject: <b>${escHtml(r.subject)}</b></p>${r.html}</body></html>`, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'" },
  });
});

phone.post('/reports/send', async c => {
  requireAdmin(c);
  const v = await body(c, reportInput);
  const r = await buildFor(c.env, v.kind, v.period);
  const err = await sendReport(c.env, r);
  if (err) fail(400, err);
  await audit(c, `Sent ${v.kind} phone report`, r.subject.slice(0, 200), 'firm');
  return c.json({ ok: true, to: r.settings.reportEmails });
});

phone.get('/reports/sent', async c => {
  requireAdmin(c);
  const { results } = await c.env.DB.prepare('SELECT kind, period, sent_at, status, error FROM phone_reports_sent ORDER BY sent_at DESC LIMIT 20').all();
  return c.json({ sent: rowsToApi(results) });
});

/* ---------------- Outgoing calls through Twilio ("ring my cell first") ---------------- */

phone.get('/outbound/setup', async c => {
  const m = c.get('member'), s = await loadPhoneSettings(c.env.DB);
  return c.json({ ready: callingReady(c.env), myCell: await staffCell(c.env, s, m.id), lines: (['ontario', 'alberta'] as const).map(k => ({ key: k, label: s.lines[k].label })) });
});

phone.post('/outbound', async c => {
  const m = c.get('member'), env = c.env;
  const v = await body(c, z.object({ to: z.string().trim().max(40), line: z.enum(['ontario', 'alberta']).default('ontario'), pncId: z.string().max(60).nullish(), clientId: z.string().max(60).nullish() }));
  if (!callingReady(env)) fail(400, 'Calling needs Twilio to be set up first (Phone settings › Connection to the phone company).');
  const to = normalizeNumber(v.to);
  if (!/^\+1\d{10}$/.test(to)) fail(400, 'Enter a 10-digit North American phone number.');
  const s = await loadPhoneSettings(env.DB);
  const cell = await staffCell(env, s, m.id);
  if (!cell) fail(400, 'Momentum doesn’t have your cell number yet. Add your mobile in the Staff directory (Edit my details), then try again.');
  if (cell === to) fail(400, 'That’s your own cell.');
  const exists = async (table: 'pncs' | 'clients', id?: string | null) => (id ? (await env.DB.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(id).first<string>('id')) ?? null : null);
  const from = await fromNumberFor(env, s, v.line);
  const base = (env.PUBLIC_BASE_URL || new URL(c.req.url).origin).replace(/\/$/, '');
  const id = await placeCall(env, {
    memberId: m.id, cell, from, to, line: v.line, pncId: await exists('pncs', v.pncId), clientId: await exists('clients', v.clientId),
    hook: (path, params) => `${base}/hooks/phone/${env.PHONE_WEBHOOK_TOKEN}/${path}?${new URLSearchParams(params)}`,
  });
  await audit(c, 'Placed a phone call', displayNumber(to), 'firm');
  return c.json({ id }, 201);
});

const OUT_FIELDS = `o.id, o.number, o.line, o.from_number, o.to_number, o.status, o.error, o.started_at, o.connected_at, o.ended_at, o.talk_seconds, o.pnc_id, o.client_id,
  m.name AS member_name, p.name AS pnc_name, TRIM(COALESCE(cl.first_name, '') || ' ' || COALESCE(cl.last_name, '')) AS client_name`;
const OUT_JOIN = 'FROM outbound_calls o JOIN members m ON m.id = o.member_id LEFT JOIN pncs p ON p.id = o.pnc_id LEFT JOIN clients cl ON cl.id = o.client_id';

phone.get('/outbound', async c => {
  const m = c.get('member'), all = isAdmin(m);
  const { results } = await c.env.DB.prepare(`SELECT ${OUT_FIELDS} ${OUT_JOIN} ${all ? '' : 'WHERE o.member_id = ?'} ORDER BY o.started_at DESC LIMIT 100`).bind(...(all ? [] : [m.id])).all();
  return c.json({ calls: rowsToApi(results) });
});

phone.get('/outbound/:id', async c => {
  const m = c.get('member'), o = await getOutbound(c.env, c.req.param('id'));
  if (!o || (o.member_id !== m.id && !isAdmin(m))) fail(404, 'Call not found.');
  return c.json({ status: o!.status, error: o!.error, talkSeconds: o!.talk_seconds, ended: !!o!.ended_at });
});
