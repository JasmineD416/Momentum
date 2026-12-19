import { Hono } from 'hono';
import { z } from 'zod';
import { DIVISION_IDS } from '../../shared/constants';
import { STAR_SIGN_IDS } from '../../shared/horoscope';
import type { AppEnv } from '../env';
import { canGrant, canManageMember, hasDivision, hasFirm, isAdmin, isOwner, requireAdmin } from '../policy';
import { assertUpdated, audit, body, fail, memberFromRow, newId, nowIso, optEmail, rev, text } from '../util';

export const people = new Hono<AppEnv>();

people.get('/me', c => c.json({ member: c.get('member') }));

/**
 * People keep their own title, staff-directory details, code name and star sign up to date. Fields left out stay as they are.
 * A code name is shown instead of the person's name in the staff directory and in messages, so it can't match anyone else's
 * code name or real name.
 */
people.patch('/me', async c => {
  const m = c.get('member');
  const v = await body(c, z.object({
    title: text(120), phone: z.string().trim().max(40).optional(), mobile: z.string().trim().max(40).optional(), about: z.string().trim().max(500).optional(),
    codeName: z.string().trim().max(40).regex(/^[^<>]*$/, 'can’t contain < or >').optional(),
    starSign: z.union([z.enum(STAR_SIGN_IDS as unknown as [string, ...string[]]), z.literal('')]).optional(),
  }));
  if (v.codeName) {
    const clash = await c.env.DB.prepare('SELECT id FROM members WHERE id <> ? AND (lower(code_name) = lower(?) OR lower(name) = lower(?))').bind(m.id, v.codeName, v.codeName).first();
    if (clash) fail(409, 'Someone else already uses that name. Choose another code name.');
  }
  await c.env.DB.prepare(`UPDATE members SET title = ?, phone = coalesce(?, phone), mobile = coalesce(?, mobile), about = coalesce(?, about),
      code_name = coalesce(?, code_name), star_sign = coalesce(?, star_sign), updated_at = ?, rev = rev + 1 WHERE id = ?`)
    .bind(v.title, v.phone ?? null, v.mobile ?? null, v.about ?? null, v.codeName ?? null, v.starSign ?? null, nowIso(), m.id).run();
  await audit(c, 'Updated profile', `${m.name}: ${v.title}`);
  return c.json({ ok: true });
});

/** Team › Staff directory: everyone with access sees each active person's code name, title, work email, phone numbers and what they handle. */
people.get('/staff', async c => {
  const { results } = await c.env.DB.prepare("SELECT id, name, code_name, title, role, email, phone, mobile, about, divisions FROM members WHERE active = 1 AND removed_at IS NULL ORDER BY role = 'Owner' DESC, coalesce(nullif(code_name, ''), name) COLLATE NOCASE").all<Record<string, unknown>>();
  return c.json({ staff: results.map(r => ({ id: r.id, name: r.name, codeName: r.code_name, title: r.title, role: r.role, email: r.email, phone: r.phone, mobile: r.mobile, about: r.about, divisions: JSON.parse(String(r.divisions || '[]')) })) });
});

/** Everyone gets names (and code names) for assignment lists; only administrators see emails, sign-in state and removals. */
people.get('/members', async c => {
  const m = c.get('member');
  const { results } = await c.env.DB.prepare('SELECT * FROM members ORDER BY role = \x27Owner\x27 DESC, name').all<Record<string, unknown>>();
  const admin = isAdmin(m);
  return c.json({
    members: results.map(r => {
      const x = { ...memberFromRow(r), number: r.number == null ? null : Number(r.number), lawyer: !!r.lawyer || r.role === 'Owner' };
      return admin ? { ...x, firstSignIn: r.first_sign_in, removedAt: r.removed_at ?? null, rev: r.rev }
        : { id: x.id, name: x.name, codeName: x.codeName, title: x.title, role: x.role, divisions: x.divisions, active: x.active, lawyer: x.lawyer };
    }),
  });
});

/**
 * Remove someone from the team: their access is switched off straight away, they leave every channel, and they drop out
 * of People and every list of names. Their records, messages and history stay. Same rules as editing them:
 * Jasmine removes anyone but herself; administrators remove ordinary Members.
 */
people.post('/members/:id/remove', async c => {
  const actor = requireAdmin(c);
  const row = await c.env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(c.req.param('id')).first<Record<string, unknown>>();
  if (!row) fail(404, 'Member not found.');
  const target = memberFromRow(row!);
  if (target.id === actor.id) fail(400, 'You can’t remove yourself.');
  if (!canManageMember(actor, target)) fail(403, 'You can’t remove this person.');
  const t = nowIso(), db = c.env.DB;
  await db.batch([
    db.prepare('UPDATE members SET active = 0, removed_at = ?, updated_at = ?, rev = rev + 1 WHERE id = ?').bind(t, t, target.id),
    db.prepare("DELETE FROM chat_members WHERE member_id = ? AND chat_id IN (SELECT id FROM chats WHERE kind = 'channel')").bind(target.id),
  ]);
  await audit(c, 'Removed from the team', target.name);
  return c.json({ ok: true });
});

/** Undo a removal: access comes back on (division access is as it was). */
people.post('/members/:id/restore', async c => {
  const actor = requireAdmin(c);
  const row = await c.env.DB.prepare('SELECT * FROM members WHERE id = ? AND removed_at IS NOT NULL').bind(c.req.param('id')).first<Record<string, unknown>>();
  if (!row) fail(404, 'Removed member not found.');
  const target = memberFromRow(row!);
  if (!canManageMember(actor, target)) fail(403, 'You can’t restore this person.');
  await c.env.DB.prepare('UPDATE members SET active = 1, removed_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ?').bind(nowIso(), target.id).run();
  await audit(c, 'Restored to the team', target.name);
  return c.json({ ok: true });
});

const memberInput = z.object({
  name: z.string().trim().min(1, 'is required').max(120),
  title: text(120),
  email: z.string().trim().toLowerCase().email('must be the person’s Google sign-in email'),
  role: z.enum(['Member', 'Administrator']),
  divisions: z.array(z.enum(DIVISION_IDS as [string, ...string[]])).default([]),
  active: z.boolean().default(true),
  /** Lawyers can own files in the JD Law file chart. Only Jasmine changes it; left out = unchanged. */
  lawyer: z.boolean().optional(),
});

people.post('/members', async c => {
  const actor = requireAdmin(c);
  const v = await body(c, memberInput);
  if (!canManageMember(actor, { role: v.role })) fail(403, 'Only Jasmine can add administrators.');
  const blocked = v.divisions.filter(d => !canGrant(actor, d));
  if (blocked.length) fail(403, 'Only Jasmine can grant JD Law, Accounting or JD Publishing.');
  const exists = await c.env.DB.prepare('SELECT id FROM members WHERE email = ?').bind(v.email).first();
  if (exists) fail(409, 'That email already belongs to a member.');
  if (v.lawyer && !isOwner(actor)) fail(403, 'Only Jasmine can mark someone as a lawyer.');
  const t = nowIso(), id = newId();
  await c.env.DB.prepare('INSERT INTO members (id, email, name, title, role, divisions, active, lawyer, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, v.email, v.name, v.title, v.role, JSON.stringify(v.divisions), v.active ? 1 : 0, v.lawyer ? 1 : 0, t, t).run();
  await audit(c, 'Added member', v.name);
  return c.json({ id }, 201);
});

people.patch('/members/:id', async c => {
  const actor = requireAdmin(c);
  const v = await body(c, memberInput.extend({ rev }));
  const row = await c.env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(c.req.param('id')).first<Record<string, unknown>>();
  if (!row) fail(404, 'Member not found.');
  const target = memberFromRow(row!);
  if (!canManageMember(actor, target) || !canManageMember(actor, { role: v.role })) fail(403, 'You can’t change this person’s access.');
  if (target.id === actor.id && !v.active) fail(400, 'You can’t turn off your own access.');
  if (row!.first_sign_in && target.email !== v.email) fail(400, 'This person has already signed in, so their email can’t be changed. Add a new member instead.');
  // Restricted divisions an administrator can't grant are kept exactly as they were.
  let divisions = v.divisions;
  if (!isOwner(actor)) {
    const kept = target.divisions.filter(d => !canGrant(actor, d));
    divisions = [...new Set([...kept, ...v.divisions.filter(d => canGrant(actor, d))])];
  }
  const dup = await c.env.DB.prepare('SELECT id FROM members WHERE email = ? AND id <> ?').bind(v.email, target.id).first();
  if (dup) fail(409, 'That email already belongs to another member.');
  const lawyer = v.lawyer === undefined || !isOwner(actor) ? Number(row!.lawyer ?? 0) : v.lawyer ? 1 : 0;
  const r = await c.env.DB.prepare('UPDATE members SET name = ?, title = ?, email = ?, role = ?, divisions = ?, active = ?, lawyer = ?, removed_at = CASE WHEN ? = 1 THEN NULL ELSE removed_at END, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?')
    .bind(v.name, v.title, v.email, v.role, JSON.stringify(divisions), v.active ? 1 : 0, lawyer, v.active ? 1 : 0, nowIso(), target.id, v.rev).run();
  assertUpdated(r, 'This person’s record');
  await audit(c, 'Updated member access', v.name);
  return c.json({ ok: true });
});

people.get('/audit', async c => {
  const m = c.get('member');
  const limit = Math.min(Number(c.req.query('limit')) || 25, 200);
  // Firm, property, JD (EA Access) and JD Personal activity is shown only to people with that division.
  const hidden = [!hasFirm(m) && "'firm'", !hasDivision(m, 'properties') && "'properties'", !hasDivision(m, 'personal') && "'personal'", !hasDivision(m, 'ea') && "'ea'"].filter(Boolean);
  const { results } = await c.env.DB.prepare(`SELECT a.*, m.name AS actor_name FROM audit a LEFT JOIN members m ON m.id = a.actor_id ${hidden.length ? `WHERE a.scope NOT IN (${hidden.join(', ')})` : ''} ORDER BY a.at DESC LIMIT ?`)
    .bind(limit).all();
  return c.json({ audit: results.map(r => ({ id: r.id, at: r.at, actor: r.actor_name, action: r.action, entity: r.entity, scope: r.scope })) });
});
