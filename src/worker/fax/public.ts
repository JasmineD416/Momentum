import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { mediaLinkValid, recordEvent, runFaxScheduler } from './engine';
import { providerFor } from './provider';

/**
 * The two Fax Centre routes the carrier reaches without signing in:
 * - POST /hooks/fax/:provider  signed carrier events (checked, stored, acknowledged; processed right after)
 * - GET  /hooks/fax/media/:id  the outgoing fax PDF, through a link that is signed and expires after two hours
 * Neither ever returns client details in an error, and neither is logged with its contents.
 */
export const faxHooks = new Hono<AppEnv>();

faxHooks.post('/hooks/fax/:provider', async c => {
  const p = providerFor(c.env);
  if (!p || p.name !== c.req.param('provider')) return c.json({ error: 'Not found.' }, 404);
  const raw = await c.req.text();
  if (raw.length > 1_000_000) return c.json({ error: 'Too large.' }, 413);
  if (!p.verify(c.env, raw, n => c.req.header(n))) {
    console.warn('Fax webhook refused: bad or missing signature');
    return c.json({ error: 'Invalid signature.' }, 401);
  }
  let ev;
  try { ev = p.parse(raw); } catch { return c.json({ error: 'Not JSON.' }, 400); }
  if (!ev.eventId || !ev.type.startsWith('fax.')) return c.json({ ok: true, ignored: true });
  await recordEvent(c.env, p.name, ev, raw);
  // Acknowledge at once; the event is processed right after (and by the once-a-minute run if this one fails).
  void runFaxScheduler(c.env).catch(e => console.error('Fax processing failed', (e as Error).message));
  return c.json({ ok: true });
});

faxHooks.get('/hooks/fax/media/:id', async c => {
  const id = c.req.param('id');
  if (!mediaLinkValid(c.env, id, c.req.query('exp') ?? '', c.req.query('sig') ?? '')) return c.text('This link isn’t valid or has expired.', 403);
  const doc = await c.env.DB.prepare("SELECT data FROM fax_documents WHERE id = ? AND kind = 'final'").bind(id).first<Uint8Array>('data');
  if (!doc) return c.text('Not found.', 404);
  return new Response(doc, { headers: { 'content-type': 'application/pdf', 'content-disposition': 'inline; filename="fax.pdf"', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' } });
});
