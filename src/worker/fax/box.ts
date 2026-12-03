import { createHash } from 'node:crypto';
import type { Env } from '../env';

/**
 * Box filing for the Fax Centre, using a Box Custom App with Client Credentials Grant (server-to-server). The app's
 * service account must be a collaborator on the matter folders. Without these settings, staff file by hand and paste
 * the Box link instead.
 */

export const boxConfigured = (env: Env) => !!(env.BOX_CLIENT_ID && env.BOX_CLIENT_SECRET && env.BOX_ENTERPRISE_ID);

let cached: { token: string; until: number } | null = null;
async function token(env: Env) {
  if (cached && cached.until > Date.now() + 60_000) return cached.token;
  const res = await fetch('https://api.box.com/oauth2/token', {
    method: 'POST', signal: AbortSignal.timeout(20_000),
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.BOX_CLIENT_ID!, client_secret: env.BOX_CLIENT_SECRET!, box_subject_type: 'enterprise', box_subject_id: env.BOX_ENTERPRISE_ID! }),
  });
  const d = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!res.ok || !d.access_token) throw new Error(`Box sign-in failed: ${d.error_description ?? res.status}`);
  cached = { token: d.access_token, until: Date.now() + (d.expires_in ?? 3600) * 1000 };
  return cached.token;
}

/** The folder id in a Box folder link such as https://app.box.com/folder/123456789. */
export const folderIdFromLink = (link: string) => /\/folder\/(\d+)/.exec(link || '')?.[1] ?? null;

/** The correspondence subfolder (by name, ignoring case) inside a matter's folder. */
export async function findSubfolder(env: Env, parentId: string, name: string) {
  const t = await token(env);
  const want = name.trim().toLowerCase();
  for (let offset = 0; offset < 5000; offset += 1000) {
    const res = await fetch(`https://api.box.com/2.0/folders/${parentId}/items?fields=id,name,type&limit=1000&offset=${offset}`, { headers: { authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(20_000) });
    if (res.status === 404) throw new Error('Momentum can’t see the matter’s Box folder. Check the folder link on the matter and that the Momentum Box app is a collaborator.');
    if (!res.ok) throw new Error(`Box returned ${res.status} while listing the matter folder.`);
    const d = (await res.json()) as { entries: { id: string; name: string; type: string }[]; total_count: number };
    const hit = d.entries.find(e => e.type === 'folder' && e.name.trim().toLowerCase() === want) ?? d.entries.find(e => e.type === 'folder' && e.name.toLowerCase().includes(want));
    if (hit) return hit.id;
    if (offset + 1000 >= d.total_count) break;
  }
  return null;
}

/**
 * Upload one file. If a file with the same name is already there and has the same contents, that file is used
 * (so a retry never makes a duplicate); a different file with the same name is an error for a person to sort out.
 */
export async function uploadFile(env: Env, folderId: string, name: string, bytes: Uint8Array) {
  const t = await token(env);
  const sha1 = createHash('sha1').update(bytes).digest('hex');
  const form = new FormData();
  form.append('attributes', JSON.stringify({ name, parent: { id: folderId } }));
  form.append('file', new Blob([bytes], { type: 'application/pdf' }), name);
  const res = await fetch('https://upload.box.com/api/2.0/files/content', { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-md5': sha1 }, body: form, signal: AbortSignal.timeout(120_000) });
  const d = (await res.json().catch(() => ({}))) as { entries?: { id: string }[]; context_info?: { conflicts?: { id: string; sha1?: string } }; message?: string };
  if (res.ok && d.entries?.[0]?.id) return d.entries[0].id;
  if (res.status === 409) {
    const c = d.context_info?.conflicts;
    if (c?.id && c.sha1 === sha1) return c.id;
    throw new Error(`A different file named “${name}” is already in the Box folder.`);
  }
  throw new Error(`Box upload failed: ${d.message ?? res.status}`);
}
export const boxFileLink = (id: string) => `https://app.box.com/file/${id}`;
