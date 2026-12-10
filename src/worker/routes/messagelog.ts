import { Hono } from 'hono';
import { z } from 'zod';
import { MESSAGE_CHANNELS, MESSAGE_FROM_TYPES, MESSAGE_OPEN, MESSAGE_RESPONSE_METHODS } from '../../shared/constants';
import { nyDate } from '../../shared/time';
import type { AppEnv } from '../env';
import { checkStaff, requireAdmin, requireFirm, requireOwner } from '../policy';
import { assertUpdated, audit, body, fail, newId, nowIso, optDate, optEmail, rev, rowsToApi, text, toApi } from '../util';

/**
 * Message tracker: incoming calls, voicemails, emails and other messages that aren't PNCs. Each one is given to the
 * person who should answer it and stays open until it is marked answered (or as needing no answer).
 * Messages can hold confidential client information, so this is for JD&Co Law Firm staff only.
 */
export const messageLog = new Hono<AppEnv>();
messageLog.use('*', async (c, next) => { requireFirm(c); await next(); });

const when = z.string().datetime({ offset: true, message: 'must be a date and time' });
const input = z.object({
  receivedAt: when,
  channel: z.enum(MESSAGE_CHANNELS),
  fromName: z.string().trim().min(1, 'is required').max(160),
  fromType: z.union([z.enum(MESSAGE_FROM_TYPES), z.literal('')]).default(''),
  organization: text(200), phone: text(80), email: optEmail,
  regarding: text(200), message: z.string().trim().min(1, 'is required').max(4000),
  forMemberId: z.string().min(1, 'is required'),
  urgency: z.enum(['Normal', 'Urgent']).default('Normal'),
  respondBy: optDate,
  status: z.enum(MESSAGE_OPEN).default('Open'),
});

const COLS = `l.*, f.name AS for_name, cb.name AS created_by_name, rb.name AS responded_by_name`;
const JOINS = `FROM message_log l LEFT JOIN members f ON f.id = l.for_member_id LEFT JOIN members cb ON cb.id = l.created_by LEFT JOIN members rb ON rb.id = l.responded_by`;

function checkTime(at: string) {
  if (Date.parse(at) > Date.now() + 5 * 60_000) fail(400, 'The time it came in can’t be in the future.');
}

/** view: open (default), mine (open and for me), done, all. */
messageLog.get('/', async c => {
  const m = c.get('member'), view = c.req.query('view') || 'open';
  const where = view === 'done' ? "WHERE l.status IN ('Responded', 'No response needed')"
    : view === 'all' ? ''
    : view === 'mine' ? "WHERE l.status IN ('Open', 'In progress') AND l.for_member_id = ?"
    : "WHERE l.status IN ('Open', 'In progress')";
  const order = view === 'done' || view === 'all' ? 'ORDER BY l.received_at DESC' : "ORDER BY l.urgency = 'Urgent' DESC, CASE WHEN l.respond_by = '' THEN 1 ELSE 0 END, l.respond_by, l.received_at";
  const stmt = c.env.DB.prepare(`SELECT ${COLS} ${JOINS} ${where} ${order} LIMIT 1000`);
  const { results } = await (view === 'mine' ? stmt.bind(m.id) : stmt).all();
  const counts = await c.env.DB.prepare("SELECT COUNT(*) AS open, SUM(for_member_id = ?) AS mine FROM message_log WHERE status IN ('Open', 'In progress')").bind(m.id).first<{ open: number; mine: number | null }>();
  return c.json({ messages: rowsToApi(results), counts: { open: counts?.open ?? 0, mine: counts?.mine ?? 0 } });
});

messageLog.get('/:id', async c => {
  const r = await c.env.DB.prepare(`SELECT ${COLS} ${JOINS} WHERE l.id = ?`).bind(c.req.param('id')).first();
  if (!r) fail(404, 'Message not found.');
  return c.json({ message: toApi(r) });
});

messageLog.post('/', async c => {
  const v = await body(c, input);
  checkTime(v.receivedAt);
  await checkStaff(c.env.DB, v.forMemberId, 'jdco', 'the person who should answer it');
  const id = newId(), t = nowIso(), me = c.get('member');
  await c.env.DB.prepare(`INSERT INTO message_log (id, received_at, channel, from_name, from_type, organization, phone, email, regarding, message, for_member_id, urgency, respond_by, status, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, new Date(v.receivedAt).toISOString(), v.channel, v.fromName, v.fromType, v.organization, v.phone, v.email, v.regarding, v.message, v.forMemberId, v.urgency, v.respondBy, v.status, me.id, t, t).run();
  await audit(c, 'Logged message', `${v.channel} from ${v.fromName}`, 'firm');
  return c.json({ id }, 201);
});

messageLog.put('/:id', async c => {
  const v = await body(c, input.extend({ status: z.enum(['Open', 'In progress', 'Responded', 'No response needed']), rev }));
  checkTime(v.receivedAt);
  const db = c.env.DB, id = c.req.param('id');
  const cur = await db.prepare('SELECT for_member_id, status FROM message_log WHERE id = ?').bind(id).first<Record<string, string>>();
  if (!cur) fail(404, 'Message not found.');
  // Someone chosen earlier can stay even if their access has since changed; a new choice must be current JD&Co staff.
  if (v.forMemberId !== cur!.for_member_id) await checkStaff(db, v.forMemberId, 'jdco', 'the person who should answer it');
  // Answered messages are closed through "Mark answered"; editing one keeps its status unless it is reopened here.
  const closing = !MESSAGE_OPEN.includes(v.status as never) && MESSAGE_OPEN.includes(cur!.status as never);
  if (closing) fail(400, 'Use Mark answered to close a message, so the reply is recorded.');
  const reopening = MESSAGE_OPEN.includes(v.status as never) && !MESSAGE_OPEN.includes(cur!.status as never);
  const r = await db.prepare(`UPDATE message_log SET received_at = ?, channel = ?, from_name = ?, from_type = ?, organization = ?, phone = ?, email = ?, regarding = ?, message = ?, for_member_id = ?, urgency = ?, respond_by = ?, status = ?,
      responded_at = CASE WHEN ? THEN NULL ELSE responded_at END, responded_by = CASE WHEN ? THEN NULL ELSE responded_by END, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
    .bind(new Date(v.receivedAt).toISOString(), v.channel, v.fromName, v.fromType, v.organization, v.phone, v.email, v.regarding, v.message, v.forMemberId, v.urgency, v.respondBy, v.status,
      reopening ? 1 : 0, reopening ? 1 : 0, nowIso(), id, v.rev).run();
  assertUpdated(r, 'This message');
  await audit(c, reopening ? 'Reopened message' : 'Updated message', `${v.channel} from ${v.fromName}`, 'firm');
  return c.json({ ok: true });
});

/** Record the reply (or that none is needed) and close the message. */
messageLog.post('/:id/answer', async c => {
  const v = await body(c, z.object({
    status: z.enum(['Responded', 'No response needed']),
    responseMethod: z.union([z.enum(MESSAGE_RESPONSE_METHODS), z.literal('')]).default(''),
    responseNotes: text(2000), rev,
  }));
  if (v.status === 'Responded' && !v.responseMethod) fail(400, 'Choose how it was answered.');
  if (v.status === 'No response needed' && !v.responseNotes) fail(400, 'Add a note saying why no response is needed.');
  const db = c.env.DB, id = c.req.param('id'), me = c.get('member');
  const cur = await db.prepare('SELECT channel, from_name FROM message_log WHERE id = ?').bind(id).first<Record<string, string>>();
  if (!cur) fail(404, 'Message not found.');
  const t = nowIso();
  const r = await db.prepare('UPDATE message_log SET status = ?, response_method = ?, response_notes = ?, responded_at = ?, responded_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?')
    .bind(v.status, v.status === 'Responded' ? v.responseMethod : '', v.responseNotes, t, me.id, t, id, v.rev).run();
  assertUpdated(r, 'This message');
  await audit(c, v.status === 'Responded' ? 'Marked message answered' : 'Marked message as needing no response', `${cur!.channel} from ${cur!.from_name}`, 'firm');
  return c.json({ ok: true });
});

/** Administrators can delete a message logged by mistake. */
messageLog.delete('/:id', async c => {
  requireOwner(c);
  const db = c.env.DB, id = c.req.param('id');
  const cur = await db.prepare('SELECT channel, from_name FROM message_log WHERE id = ?').bind(id).first<Record<string, string>>();
  if (!cur) fail(404, 'Message not found.');
  await db.prepare('DELETE FROM message_log WHERE id = ?').bind(id).run();
  await audit(c, 'Deleted message', `${cur!.channel} from ${cur!.from_name}`, 'firm');
  return c.json({ ok: true });
});

/** Attention Centre: open messages for this person, and anything past its respond-by date. */
export async function messageAlerts(db: D1Database, memberId: string, today: string) {
  const { results } = await db.prepare("SELECT id, channel, from_name, regarding, urgency, respond_by, received_at FROM message_log WHERE status IN ('Open', 'In progress') AND for_member_id = ? ORDER BY received_at LIMIT 100")
    .bind(memberId).all<Record<string, string>>();
  return results.map(r => {
    const overdue = !!r.respond_by && r.respond_by < today;
    return {
      key: `msg:${r.id}${overdue ? `:late:${r.respond_by}` : ''}`,
      kind: overdue ? 'Message overdue' : r.urgency === 'Urgent' ? 'Urgent message for you' : 'Message for you',
      title: `${r.channel} from ${r.from_name}`,
      detail: [r.regarding, r.respond_by ? `answer by ${r.respond_by}` : ''].filter(Boolean).join(' · '),
      date: r.respond_by || nyDate(new Date(r.received_at)), link: `message/${r.id}`,
    };
  });
}
