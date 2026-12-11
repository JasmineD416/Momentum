import type { MiddlewareHandler } from 'hono';
import { DIVISION_IDS } from '../shared/constants';
import type { AppEnv, Env } from './env';
import { SESSION_COOKIE, signInReady } from './google';
import { MAX_TEAM_FILE_BYTES } from './files';
import { MAX_INVOICE_BYTES } from './routes/claims';
import { unseal } from './session';
import { fail, memberFromRow, newId, nowIso } from './util';

/**
 * Work out who is signed in.
 * Production: "Sign in with Google" (google.ts) leaves a signed session cookie; we verify it on every request.
 * Development: a stand-in identity from .env, never available when ENVIRONMENT is "production".
 */
export async function signedInEmail(req: Request, env: Env): Promise<string> {
  // Defence in depth: the stand-in identity also requires the request to be addressed to this computer.
  const host = new URL(req.url).hostname;
  if (env.ENVIRONMENT === 'development' && (host === 'localhost' || host === '127.0.0.1' || host === '[::1]')) {
    const email = req.headers.get('x-dev-user') || env.DEV_USER_EMAIL;
    if (!email) fail(401, 'Set DEV_USER_EMAIL in .env for local development.');
    return email!.trim().toLowerCase();
  }
  if (!signInReady(env)) fail(500, 'Sign-in isn’t configured yet. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, SESSION_SECRET and PUBLIC_BASE_URL (see GO-LIVE.md).');
  const cookie = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`).exec(req.headers.get('cookie') || '')?.[1];
  const session = await unseal<{ email: string }>(cookie, env.SESSION_SECRET!);
  if (!session || typeof session.email !== 'string' || !session.email) fail(401, 'Please sign in.');
  return session!.email.toLowerCase();
}
/** Resolve the signed-in Google account to an active Momentum member, creating the Owner on first sign-in. */
export const requireMember: MiddlewareHandler<AppEnv> = async (c, next) => {
  const email = await signedInEmail(c.req.raw, c.env);
  const db = c.env.DB;
  let row = await db.prepare('SELECT * FROM members WHERE email = ?').bind(email).first<Record<string, unknown>>();
  if (!row && c.env.OWNER_EMAIL && email === c.env.OWNER_EMAIL.trim().toLowerCase()) {
    const owner = await db.prepare("SELECT id FROM members WHERE role = 'Owner'").first();
    if (!owner) {
      const t = nowIso();
      await db.prepare("INSERT INTO members (id, email, name, title, role, divisions, active, first_sign_in, created_at, updated_at) VALUES (?, ?, 'Jasmine Daya', '', 'Owner', ?, 1, ?, ?, ?)")
        .bind(newId(), email, JSON.stringify(DIVISION_IDS), t, t, t).run();
      row = await db.prepare('SELECT * FROM members WHERE email = ?').bind(email).first<Record<string, unknown>>();
    }
  }
  if (!row) fail(403, `You’re signed in as ${email}, which isn’t a Momentum member. Ask Jasmine to add you in People and access.`);
  const member = memberFromRow(row!);
  if (!member.active) fail(403, 'Your Momentum access has been turned off. Ask Jasmine if this is a mistake.');
  if (!row!.first_sign_in) await db.prepare('UPDATE members SET first_sign_in = ? WHERE id = ?').bind(nowIso(), member.id).run();
  c.set('member', member);
  await next();
};

/** The routes that take a raw file upload, and their size limits. */
const UPLOADS = [
  { path: /^\/api\/claims\/[^/]+\/invoices$/, max: MAX_INVOICE_BYTES },
  { path: /^\/api\/payables\/[^/]+\/files$/, max: MAX_INVOICE_BYTES },
  { path: /^\/api\/chat\/[^/]+\/files$/, max: MAX_TEAM_FILE_BYTES },
  { path: /^\/api\/library\/[^/]+\/file$/, max: MAX_TEAM_FILE_BYTES },
  { path: /^\/api\/faxes\/[^/]+\/documents$/, max: MAX_TEAM_FILE_BYTES },
  { path: /^\/api\/fax\/settings\/logo$/, max: 2 * 1024 * 1024 },
  { path: /^\/api\/file-chart\/import$/, max: 10 * 1024 * 1024 },
  { path: /^\/api\/mcc\/import$/, max: 5 * 1024 * 1024 },
  { path: /^\/api\/mcc\/imports\/(metrics|socialpilot)$/, max: 5 * 1024 * 1024 },
  { path: /^\/api\/studio\/editions\/[^/]+\/files$/, max: 20 * 1024 * 1024 },
  { path: /^\/api\/studio\/feedback\/[^/]+\/attachment$/, max: 20 * 1024 * 1024 },
  { path: /^\/api\/fax\/simulate\/incoming$/, max: MAX_TEAM_FILE_BYTES },
  { path: /^\/api\/email\/assets$/, max: 5 * 1024 * 1024 },
];

/** Mutations must come from this site as JSON (blocks cross-site form posts). */
export const sameOriginJson: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const origin = c.req.header('origin');
    if (origin && origin !== new URL(c.req.url).origin) fail(403, 'Requests must come from Momentum itself.');
    const type = (c.req.header('content-type') || '').toLowerCase();
    const len = Number(c.req.header('content-length') || 0);
    // File uploads (invoices, message attachments, team documents) are the only places a raw file is sent. They must name
    // Momentum as their origin; a cross-site page can't send this content type without a preflight, which Momentum never approves.
    const upload = c.req.method === 'POST' && type.startsWith('application/octet-stream') ? UPLOADS.find(u => u.path.test(c.req.path)) : undefined;
    if (upload) {
      if (!origin) fail(403, 'Requests must come from Momentum itself.');
      if (len > upload.max) fail(413, `Files can be up to ${Math.round(upload.max / 1024 / 1024)} MB.`);
    } else {
      if (!type.startsWith('application/json')) fail(415, 'Send JSON.');
      if (len > 1024 * 1024) fail(413, 'That request is too large.');
    }
  }
  await next();
};
