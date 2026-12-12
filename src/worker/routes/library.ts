import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { BRAND_FILE_KINDS, DIVISION_IDS, TEAM_DOC_SECTIONS } from '../../shared/constants';
import type { AppEnv } from '../env';
import { fileResponse, readUpload } from '../files';
import { isAdmin, requireAdmin } from '../policy';
import { audit, body, fail, httpsUrl, newId, nowIso, rev, rowsToApi, text } from '../util';

/**
 * Team › Team documents (employee handbook, policies, other team documents) and Team › Letterhead & logos.
 * Everyone with Momentum access can open and download them. Administrators add, change and replace team documents;
 * anyone can add, change and replace letterhead and logos. Only administrators remove items.
 * Each item is an uploaded file, a Box link, or both.
 */
export const library = new Hono<AppEnv>();

const SECTION_IDS = TEAM_DOC_SECTIONS.map(s => s.id) as [string, ...string[]];
const input = z.object({
  section: z.enum(SECTION_IDS),
  title: z.string().trim().min(1, 'is required').max(200),
  kind: z.union([z.enum(BRAND_FILE_KINDS), z.literal('')]).default(''),
  division: z.string().default('').refine(d => d === '' || (DIVISION_IDS as readonly string[]).includes(d), 'must be a division'),
  description: text(1000),
  link: httpsUrl,
});
type Input = z.infer<typeof input>;
const tidy = <T extends Input>(v: T): T => (v.section === 'brand' ? v : { ...v, kind: '', division: '' });

/** Letterhead & logos (section "brand") are open to everyone; every other section needs an administrator. */
function requireEditor(c: Context<AppEnv>, ...sections: unknown[]) {
  const m = c.get('member');
  if (isAdmin(m) || sections.every(s => s === 'brand')) return m;
  return requireAdmin(c);
}

async function load(c: Context<AppEnv>, id: string) {
  const row = await c.env.DB.prepare('SELECT id, section, title, file_name, rev FROM team_docs WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!row) fail(404, 'Document not found.');
  return row!;
}

library.get('/', async c => {
  const section = c.req.query('section');
  const { results } = await c.env.DB.prepare(`SELECT d.id, d.section, d.title, d.kind, d.division, d.description, d.link, d.file_name, d.content_type, d.size, d.updated_at, d.rev,
      u.name AS updated_by_name FROM team_docs d LEFT JOIN members u ON u.id = d.updated_by ${section ? 'WHERE d.section = ?' : ''} ORDER BY d.section, d.division, d.title`)
    .bind(...(section ? [section] : [])).all();
  return c.json({ docs: rowsToApi(results) });
});

library.post('/', async c => {
  const v = tidy(await body(c, input));
  const m = requireEditor(c, v.section);
  const id = newId(), t = nowIso();
  await c.env.DB.prepare(`INSERT INTO team_docs (id, section, title, kind, division, description, link, created_by, created_at, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, v.section, v.title, v.kind, v.division, v.description, v.link, m.id, t, m.id, t).run();
  await audit(c, 'Added team document', v.title);
  return c.json({ id }, 201);
});

library.patch('/:id', async c => {
  const v = tidy(await body(c, input.extend({ rev })));
  const row = await load(c, c.req.param('id'));
  const m = requireEditor(c, row.section, v.section);
  const r = await c.env.DB.prepare('UPDATE team_docs SET section = ?, title = ?, kind = ?, division = ?, description = ?, link = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?')
    .bind(v.section, v.title, v.kind, v.division, v.description, v.link, m.id, nowIso(), row.id, v.rev).run();
  if (!r.meta.changes) fail(409, 'This document was changed by someone else since you opened it. Refresh and try again.');
  await audit(c, 'Updated team document', v.title);
  return c.json({ ok: true });
});

library.post('/:id/remove', async c => {
  requireAdmin(c);
  const row = await load(c, c.req.param('id'));
  await c.env.DB.prepare('DELETE FROM team_docs WHERE id = ?').bind(row.id).run();
  await audit(c, 'Removed team document', String(row.title));
  return c.json({ ok: true });
});

/** Upload (or replace) the item's file, sent as the raw request body. */
library.post('/:id/file', async c => {
  const row = await load(c, c.req.param('id'));
  const m = requireEditor(c, row.section);
  const f = await readUpload(c.req);
  await c.env.DB.prepare('UPDATE team_docs SET file_name = ?, content_type = ?, size = ?, data = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ?')
    .bind(f.name, f.type, f.bytes.length, f.bytes, m.id, nowIso(), row.id).run();
  await audit(c, row.file_name ? 'Replaced team document file' : 'Uploaded team document file', `${row.title}: ${f.name}`);
  return c.json({ ok: true }, 201);
});

library.get('/:id/file', async c => {
  const f = await c.env.DB.prepare('SELECT file_name, content_type, data FROM team_docs WHERE id = ? AND data IS NOT NULL').bind(c.req.param('id'))
    .first<{ file_name: string; content_type: string; data: Uint8Array }>();
  if (!f) fail(404, 'File not found.');
  return fileResponse(f!, c.req.query('download') === '1');
});
