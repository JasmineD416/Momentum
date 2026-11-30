import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { fileResponse, readUpload } from '../files';
import { isAdmin } from '../policy';
import { audit, body, fail, newId, nowIso, rev, rowsToApi, text } from '../util';

/** Messages show each person's code name when they have chosen one. */
/**
 * Team › Direct messages. Direct conversations are one-to-one or a small group (up to 9 people); each set of people has
 * one conversation. Channels are started by anyone and are either open (anyone can find and join them) or private
 * (only people who are added). Only the people in a conversation can read it, administrators included.
 * People edit and remove their own messages; the earlier wording is kept in chat_message_history for the firm's records.
 */
export const chat = new Hono<AppEnv>();

const MAX_DIRECT = 8; // other people in a direct conversation
const PAGE = 100;
const NEXT_VER = '(SELECT coalesce(max(ver), 0) + 1 FROM chat_messages)';

type Row = Record<string, unknown>;
const ids = z.array(z.string().min(1)).max(200).default([]);

async function activeMembers(c: Context<AppEnv>, memberIds: string[]) {
  const unique = [...new Set(memberIds)];
  if (!unique.length) return [];
  const { results } = await c.env.DB.prepare(`SELECT id FROM members WHERE active = 1 AND id IN (${unique.map(() => '?').join(',')})`).bind(...unique).all<Row>();
  if (results.length !== unique.length) fail(400, 'Choose people who currently have Momentum access.');
  return unique;
}

/** The conversation, if this person is in it. Open channels can also be looked at before joining (join=true). */
async function load(c: Context<AppEnv>, id: string, opts: { allowOpen?: boolean } = {}) {
  const m = c.get('member');
  const row = await c.env.DB.prepare(`SELECT ch.*, cm.member_id AS mine, cm.last_read_id FROM chats ch
    LEFT JOIN chat_members cm ON cm.chat_id = ch.id AND cm.member_id = ? WHERE ch.id = ?`).bind(m.id, id).first<Row>();
  if (!row || (!row.mine && !(opts.allowOpen && row.kind === 'channel' && !row.private))) fail(404, 'Conversation not found.');
  return row!;
}
const canManage = (c: Context<AppEnv>, row: Row) => row.kind === 'channel' && (row.created_by === c.get('member').id || isAdmin(c.get('member')));
function requireOpenForPosting(row: Row) {
  if (!row.mine) fail(403, 'Join this channel to post in it.');
  if (row.archived) fail(400, 'This channel is archived, so new messages can’t be posted.');
}

/* ---------------- Conversations ---------------- */

chat.get('/', async c => {
  const m = c.get('member'), db = c.env.DB;
  const [{ results: mine }, { results: people }, { results: open }] = await db.batch<Row>([
    db.prepare(`SELECT ch.id, ch.kind, ch.name, ch.about, ch.private, ch.created_by, ch.archived, ch.last_message_at, ch.rev, cm.last_read_id,
        (SELECT count(*) FROM chat_messages x WHERE x.chat_id = ch.id AND x.id > cm.last_read_id AND x.member_id IS NOT ? AND x.deleted_at IS NULL) AS unread,
        (SELECT x.body FROM chat_messages x WHERE x.chat_id = ch.id AND x.deleted_at IS NULL ORDER BY x.id DESC LIMIT 1) AS last_body,
        (SELECT coalesce(nullif(mm.code_name, ''), mm.name) FROM chat_messages x JOIN members mm ON mm.id = x.member_id WHERE x.chat_id = ch.id AND x.deleted_at IS NULL ORDER BY x.id DESC LIMIT 1) AS last_from
      FROM chats ch JOIN chat_members cm ON cm.chat_id = ch.id AND cm.member_id = ?
      ORDER BY coalesce(ch.last_message_at, ch.created_at) DESC`).bind(m.id, m.id),
    db.prepare(`SELECT cm.chat_id, mm.id, coalesce(nullif(mm.code_name, ''), mm.name) AS name, mm.active FROM chat_members cm JOIN members mm ON mm.id = cm.member_id
      WHERE cm.chat_id IN (SELECT chat_id FROM chat_members WHERE member_id = ?) ORDER BY 3 COLLATE NOCASE`).bind(m.id),
    db.prepare(`SELECT ch.id, ch.name, ch.about, (SELECT count(*) FROM chat_members x WHERE x.chat_id = ch.id) AS member_count FROM chats ch
      WHERE ch.kind = 'channel' AND ch.private = 0 AND ch.archived = 0 AND NOT EXISTS (SELECT 1 FROM chat_members x WHERE x.chat_id = ch.id AND x.member_id = ?)
      ORDER BY ch.name`).bind(m.id),
  ]);
  const byChat = new Map<string, Row[]>();
  for (const p of people) byChat.set(String(p.chat_id), [...(byChat.get(String(p.chat_id)) ?? []), { id: p.id, name: p.name, active: !!p.active }]);
  const chats = rowsToApi<Row>(mine).map(ch => ({ ...ch, members: byChat.get(String(ch.id)) ?? [], canManage: canManage(c, { ...ch, created_by: ch.createdBy }) }));
  return c.json({ chats, openChannels: rowsToApi(open) });
});

/** Unread messages across everything this person is in, and the newest one (for the menu count and desktop alerts). */
chat.get('/unread', async c => {
  const m = c.get('member'), db = c.env.DB;
  const where = `FROM chat_messages x JOIN chat_members cm ON cm.chat_id = x.chat_id AND cm.member_id = ?
    WHERE x.id > cm.last_read_id AND x.member_id IS NOT ? AND x.deleted_at IS NULL`;
  const [{ results: [count] }, { results: [latest] }] = await db.batch<Row>([
    db.prepare(`SELECT count(*) AS n ${where}`).bind(m.id, m.id),
    db.prepare(`SELECT x.id, x.chat_id, x.body, coalesce(nullif(mm.code_name, ''), mm.name) AS from_name, ch.kind, ch.name AS chat_name,
        EXISTS (SELECT 1 FROM chat_files f WHERE f.message_id = x.id) AS has_file
      ${where.replace('FROM chat_messages x', 'FROM chat_messages x JOIN chats ch ON ch.id = x.chat_id LEFT JOIN members mm ON mm.id = x.member_id')}
      ORDER BY x.id DESC LIMIT 1`).bind(m.id, m.id),
  ]);
  return c.json({ unread: Number(count?.n ?? 0), latest: latest ? { ...rowsToApi([latest])[0], body: String(latest.body).slice(0, 140) } : null });
});

/** Open the direct conversation with these people, starting it if it doesn't exist yet. */
chat.post('/direct', async c => {
  const m = c.get('member'), db = c.env.DB;
  const v = await body(c, z.object({ memberIds: ids }));
  const others = (await activeMembers(c, v.memberIds.filter(x => x !== m.id)));
  if (!others.length) fail(400, 'Choose at least one person to message.');
  if (others.length > MAX_DIRECT) fail(400, `A direct message can include up to ${MAX_DIRECT} other people. Start a channel for a bigger group.`);
  const key = [m.id, ...others].sort().join(',');
  const found = await db.prepare('SELECT id FROM chats WHERE dm_key = ?').bind(key).first<string>('id');
  if (found) return c.json({ id: found });
  const id = newId(), t = nowIso();
  await db.batch([
    db.prepare("INSERT INTO chats (id, kind, dm_key, created_by, created_at) VALUES (?, 'direct', ?, ?, ?)").bind(id, key, m.id, t),
    ...[m.id, ...others].map(p => db.prepare('INSERT INTO chat_members (chat_id, member_id, joined_at) VALUES (?, ?, ?)').bind(id, p, t)),
  ]);
  return c.json({ id }, 201);
});

const channelInput = z.object({ name: z.string().trim().min(1, 'is required').max(60), about: text(300), private: z.boolean().default(false) });

async function nameFree(c: Context<AppEnv>, name: string, except = '') {
  const clash = await c.env.DB.prepare("SELECT id FROM chats WHERE kind = 'channel' AND archived = 0 AND lower(name) = lower(?) AND id <> ?").bind(name, except).first();
  if (clash) fail(409, 'There’s already a channel with that name.');
}

chat.post('/channels', async c => {
  const m = c.get('member'), db = c.env.DB;
  const v = await body(c, channelInput.extend({ memberIds: ids }));
  await nameFree(c, v.name);
  const people = await activeMembers(c, [m.id, ...v.memberIds]);
  const id = newId(), t = nowIso();
  await db.batch([
    db.prepare("INSERT INTO chats (id, kind, name, about, private, created_by, created_at) VALUES (?, 'channel', ?, ?, ?, ?, ?)").bind(id, v.name, v.about, v.private ? 1 : 0, m.id, t),
    ...people.map(p => db.prepare('INSERT INTO chat_members (chat_id, member_id, joined_at) VALUES (?, ?, ?)').bind(id, p, t)),
  ]);
  await audit(c, 'Started channel', v.name);
  return c.json({ id }, 201);
});

chat.patch('/channels/:id', async c => {
  const v = await body(c, channelInput.extend({ archived: z.boolean().default(false), rev }));
  const row = await load(c, c.req.param('id'));
  if (!canManage(c, row)) fail(403, 'Only the person who started this channel, or an administrator, can change it.');
  if (!v.archived) await nameFree(c, v.name, String(row.id));
  const r = await c.env.DB.prepare('UPDATE chats SET name = ?, about = ?, private = ?, archived = ?, rev = rev + 1 WHERE id = ? AND rev = ?')
    .bind(v.name, v.about, v.private ? 1 : 0, v.archived ? 1 : 0, row.id, v.rev).run();
  if (!r.meta.changes) fail(409, 'This channel was changed by someone else. Refresh and try again.');
  await audit(c, v.archived && !row.archived ? 'Archived channel' : 'Updated channel', v.name);
  return c.json({ ok: true });
});

/** Anyone in a channel can add people to it. */
chat.post('/channels/:id/members', async c => {
  const v = await body(c, z.object({ memberIds: ids }));
  const row = await load(c, c.req.param('id'));
  if (row.kind !== 'channel') fail(400, 'Start a new direct message to include more people.');
  requireOpenForPosting(row);
  const people = await activeMembers(c, v.memberIds);
  const t = nowIso(), db = c.env.DB;
  const last = await db.prepare('SELECT coalesce(max(id), 0) AS n FROM chat_messages WHERE chat_id = ?').bind(row.id).first<number>('n');
  if (people.length) await db.batch(people.map(p => db.prepare('INSERT INTO chat_members (chat_id, member_id, joined_at, last_read_id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').bind(row.id, p, t, last)));
  return c.json({ ok: true });
});

/** People leave a channel themselves; the channel's starter or an administrator can remove others. */
chat.post('/channels/:id/members/:mid/remove', async c => {
  const row = await load(c, c.req.param('id'));
  const target = c.req.param('mid');
  if (row.kind !== 'channel') fail(400, 'You can’t leave a direct message.');
  if (target !== c.get('member').id && !canManage(c, row)) fail(403, 'Only the person who started this channel, or an administrator, can remove people.');
  await c.env.DB.prepare('DELETE FROM chat_members WHERE chat_id = ? AND member_id = ?').bind(row.id, target).run();
  return c.json({ ok: true });
});

chat.post('/channels/:id/join', async c => {
  const row = await load(c, c.req.param('id'), { allowOpen: true });
  if (row.archived) fail(400, 'This channel is archived.');
  const last = await c.env.DB.prepare('SELECT coalesce(max(id), 0) AS n FROM chat_messages WHERE chat_id = ?').bind(row.id).first<number>('n');
  // Joining shows the history but doesn't count it as unread.
  await c.env.DB.prepare('INSERT INTO chat_members (chat_id, member_id, joined_at, last_read_id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').bind(row.id, c.get('member').id, nowIso(), last).run();
  return c.json({ ok: true });
});

/* ---------------- Messages ---------------- */

async function messages(c: Context<AppEnv>, chatId: string, where: string, args: unknown[], limit = PAGE) {
  const db = c.env.DB;
  const { results } = await db.prepare(`SELECT x.id, x.member_id, coalesce(nullif(mm.code_name, ''), mm.name) AS member_name, x.body, x.created_at, x.edited_at, x.deleted_at, x.ver FROM chat_messages x
    LEFT JOIN members mm ON mm.id = x.member_id WHERE x.chat_id = ? AND ${where} ORDER BY x.id DESC LIMIT ?`).bind(chatId, ...args, limit).all<Row>();
  results.reverse();
  const live = results.filter(r => !r.deleted_at).map(r => Number(r.id));
  const files = new Map<number, Row[]>();
  if (live.length) {
    const { results: fr } = await db.prepare(`SELECT id, message_id, file_name, content_type, size FROM chat_files WHERE message_id IN (${live.map(() => '?').join(',')})`).bind(...live).all<Row>();
    for (const f of rowsToApi<Row>(fr)) files.set(Number(f.messageId), [...(files.get(Number(f.messageId)) ?? []), f]);
  }
  return rowsToApi<Row>(results).map(r => ({ ...r, files: files.get(Number(r.id)) ?? [] }));
}

/** The latest messages (or, with ?before=, older ones; with ?after=<ver>, only what changed since). */
chat.get('/:id/messages', async c => {
  const row = await load(c, c.req.param('id'), { allowOpen: true });
  const after = Number(c.req.query('after') || 0), before = Number(c.req.query('before') || 0);
  const list = after
    ? await messages(c, String(row.id), 'x.ver > ?', [after], 500)
    : before ? await messages(c, String(row.id), 'x.id < ?', [before]) : await messages(c, String(row.id), '1 = 1', []);
  const ver = await c.env.DB.prepare('SELECT coalesce(max(ver), 0) AS n FROM chat_messages WHERE chat_id = ?').bind(row.id).first<number>('n');
  return c.json({ messages: list, ver: Number(ver), lastReadId: Number(row.last_read_id ?? 0), member: !!row.mine, more: !after && list.length === PAGE });
});

chat.post('/:id/messages', async c => {
  const m = c.get('member');
  const v = await body(c, z.object({ body: z.string().trim().min(1, 'Write a message first.').max(5000) }));
  const row = await load(c, c.req.param('id'), { allowOpen: true });
  requireOpenForPosting(row);
  const t = nowIso(), db = c.env.DB;
  const r = await db.prepare(`INSERT INTO chat_messages (chat_id, member_id, body, created_at, ver) VALUES (?, ?, ?, ?, ${NEXT_VER})`).bind(row.id, m.id, v.body, t).run();
  const id = r.meta.last_row_id;
  await db.batch([
    db.prepare('UPDATE chats SET last_message_at = ? WHERE id = ?').bind(t, row.id),
    db.prepare('UPDATE chat_members SET last_read_id = ? WHERE chat_id = ? AND member_id = ?').bind(id, row.id, m.id),
  ]);
  return c.json({ id }, 201);
});

async function ownMessage(c: Context<AppEnv>) {
  const row = await load(c, c.req.param('id')!);
  const msg = await c.env.DB.prepare('SELECT * FROM chat_messages WHERE id = ? AND chat_id = ?').bind(Number(c.req.param('mid')), row.id).first<Row>();
  if (!msg || msg.deleted_at) fail(404, 'Message not found.');
  if (msg!.member_id !== c.get('member').id) fail(403, 'You can only change your own messages.');
  return { row, msg: msg! };
}

chat.patch('/:id/messages/:mid', async c => {
  const v = await body(c, z.object({ body: z.string().trim().min(1, 'A message can’t be empty. Remove it instead.').max(5000) }));
  const { row, msg } = await ownMessage(c);
  if (row.archived) fail(400, 'This channel is archived.');
  if (v.body === msg.body) return c.json({ ok: true });
  const t = nowIso(), db = c.env.DB;
  await db.batch([
    db.prepare("INSERT INTO chat_message_history (message_id, body, change, changed_at) VALUES (?, ?, 'edited', ?)").bind(msg.id, msg.body, t),
    db.prepare(`UPDATE chat_messages SET body = ?, edited_at = ?, ver = ${NEXT_VER} WHERE id = ?`).bind(v.body, t, msg.id),
  ]);
  return c.json({ ok: true });
});

chat.post('/:id/messages/:mid/remove', async c => {
  const { msg } = await ownMessage(c);
  const t = nowIso(), db = c.env.DB;
  await db.batch([
    db.prepare("INSERT INTO chat_message_history (message_id, body, change, changed_at) VALUES (?, ?, 'removed', ?)").bind(msg.id, msg.body, t),
    db.prepare(`UPDATE chat_messages SET body = '', deleted_at = ?, ver = ${NEXT_VER} WHERE id = ?`).bind(t, msg.id),
  ]);
  return c.json({ ok: true });
});

/** Mark everything up to this message as read. */
chat.post('/:id/read', async c => {
  const v = await body(c, z.object({ lastId: z.number().int().min(0) }));
  const row = await load(c, c.req.param('id'));
  await c.env.DB.prepare('UPDATE chat_members SET last_read_id = max(last_read_id, min(?, (SELECT coalesce(max(id), 0) FROM chat_messages WHERE chat_id = ?))) WHERE chat_id = ? AND member_id = ?')
    .bind(v.lastId, row.id, row.id, c.get('member').id).run();
  return c.json({ ok: true });
});

/* ---------------- Attachments: each file is posted as its own message ---------------- */

chat.post('/:id/files', async c => {
  const m = c.get('member');
  const row = await load(c, c.req.param('id'), { allowOpen: true });
  requireOpenForPosting(row);
  const f = await readUpload(c.req);
  const t = nowIso(), db = c.env.DB;
  const r = await db.prepare(`INSERT INTO chat_messages (chat_id, member_id, body, created_at, ver) VALUES (?, ?, '', ?, ${NEXT_VER})`).bind(row.id, m.id, t).run();
  const id = r.meta.last_row_id;
  await db.batch([
    db.prepare('INSERT INTO chat_files (id, message_id, file_name, content_type, size, data) VALUES (?, ?, ?, ?, ?, ?)').bind(newId(), id, f.name, f.type, f.bytes.length, f.bytes),
    db.prepare('UPDATE chats SET last_message_at = ? WHERE id = ?').bind(t, row.id),
    db.prepare('UPDATE chat_members SET last_read_id = ? WHERE chat_id = ? AND member_id = ?').bind(id, row.id, m.id),
  ]);
  return c.json({ id }, 201);
});

chat.get('/:id/files/:fid', async c => {
  const row = await load(c, c.req.param('id'), { allowOpen: true });
  const f = await c.env.DB.prepare(`SELECT f.file_name, f.content_type, f.data FROM chat_files f JOIN chat_messages x ON x.id = f.message_id
    WHERE f.id = ? AND x.chat_id = ? AND x.deleted_at IS NULL`).bind(c.req.param('fid'), row.id).first<{ file_name: string; content_type: string; data: Uint8Array }>();
  if (!f) fail(404, 'File not found.');
  return fileResponse(f!, c.req.query('download') === '1');
});
