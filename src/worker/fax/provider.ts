import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import type { Env } from '../env';
import { newId } from '../util';

/**
 * The carrier behind the Fax Centre, kept behind one small interface so another carrier can be swapped in.
 * - "telnyx": Telnyx Programmable Fax (https://developers.telnyx.com). Keys are server secrets in .env.
 * - "simulated": development and tests only. Pretends to be a carrier so every screen and rule can be tried without a number.
 */

export type SendRequest = { to: string; from: string; mediaUrl: string; clientState: string; webhookUrl: string; displayName: string; pages: number };
export type SendResult =
  | { ok: true; ref: string }
  /** The carrier answered and refused: nothing was sent. */
  | { ok: false; refused: true; error: string; retry: boolean; invalidNumber: boolean }
  /** No clear answer (network error or timeout): the fax may or may not have been accepted. */
  | { ok: false; refused: false; error: string };
export type LookupResult = { found: false } | { found: true; status: string; failureReason: string; pages: number | null; duration: number | null };
/** A carrier event in Momentum's shape (also kept exactly as received in fax_events.payload). */
export type CarrierEvent = { eventId: string; type: string; occurredAt: string | null; payload: Record<string, unknown> };

export interface FaxProvider {
  name: string;
  /** Whether the keys and settings this carrier needs are present. */
  ready(env: Env): { ok: boolean; missing: string[] };
  send(env: Env, r: SendRequest): Promise<SendResult>;
  lookup(env: Env, ref: string): Promise<LookupResult | null>;
  /** Checks the webhook signature on the raw body. */
  verify(env: Env, raw: string, headers: (name: string) => string | undefined): boolean;
  parse(raw: string): CarrierEvent;
  download(env: Env, url: string): Promise<Uint8Array>;
}

/* ---------------- Telnyx ---------------- */
const TELNYX = 'https://api.telnyx.com/v2';
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
/** Webhooks older or newer than this are refused (replayed or forged). */
export const WEBHOOK_TOLERANCE_SECONDS = 300;
/** Failure reasons that mean the number itself is wrong; fixing the number is the only cure. */
const INVALID_NUMBER = ['destination_invalid', 'receiver_invalid_number_format', 'receiver_unallocated_number', 'receiver_incompatible_destination', 'destination_not_in_countries_whitelist', 'destination_not_in_service_plan', 'unverified_destination_not_allowed'];

function publicKey(env: Env) {
  const k = (env.TELNYX_PUBLIC_KEY || '').trim();
  const raw = /^[0-9a-f]{64}$/i.test(k) ? Buffer.from(k, 'hex') : Buffer.from(k, 'base64');
  if (raw.length !== 32) throw new Error('TELNYX_PUBLIC_KEY must be the 32-byte Ed25519 public key from the Telnyx portal (base64).');
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: 'der', type: 'spki' });
}

async function telnyxFetch(env: Env, path: string, init: RequestInit = {}) {
  return fetch(`${TELNYX}${path}`, {
    ...init, signal: AbortSignal.timeout(20_000),
    headers: { authorization: `Bearer ${env.TELNYX_API_KEY}`, accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) },
  });
}

export const telnyx: FaxProvider = {
  name: 'telnyx',
  ready(env) {
    const missing = [['TELNYX_API_KEY', env.TELNYX_API_KEY], ['TELNYX_CONNECTION_ID', env.TELNYX_CONNECTION_ID], ['TELNYX_PUBLIC_KEY', env.TELNYX_PUBLIC_KEY], ['FAX_MEDIA_SECRET', env.FAX_MEDIA_SECRET], ['PUBLIC_BASE_URL', env.PUBLIC_BASE_URL]]
      .filter(([, v]) => !v).map(([k]) => k as string);
    return { ok: !missing.length, missing };
  },
  async send(env, r) {
    let res: Response;
    try {
      res = await telnyxFetch(env, '/faxes', {
        method: 'POST',
        body: JSON.stringify({
          connection_id: env.TELNYX_CONNECTION_ID, to: r.to, from: r.from, media_url: r.mediaUrl, quality: 'high',
          from_display_name: r.displayName.replace(/[^A-Za-z0-9 \-_~!.+]/g, '').slice(0, 128) || undefined,
          webhook_url: r.webhookUrl, client_state: Buffer.from(r.clientState).toString('base64'), store_media: false,
        }),
      });
    } catch (e) {
      return { ok: false, refused: false, error: `No answer from Telnyx (${(e as Error).name === 'TimeoutError' ? 'timed out' : 'network error'}).` };
    }
    const data = (await res.json().catch(() => ({}))) as { data?: { id?: string }; errors?: { title?: string; detail?: string; code?: string }[] };
    if (res.ok && data.data?.id) return { ok: true, ref: data.data.id };
    if (res.status >= 500) return { ok: false, refused: false, error: `Telnyx returned ${res.status}; it may or may not have accepted the fax.` };
    const err = data.errors?.[0];
    const error = [err?.title, err?.detail].filter(Boolean).join(': ') || `Telnyx refused the fax (${res.status}).`;
    return { ok: false, refused: true, error, retry: res.status === 429, invalidNumber: res.status === 422 && /\b(to|number|destination)\b/i.test(error) };
  },
  async lookup(env, ref) {
    try {
      const res = await telnyxFetch(env, `/faxes/${encodeURIComponent(ref)}`);
      if (res.status === 404) return { found: false };
      if (!res.ok) return null;
      const d = ((await res.json()) as { data?: Record<string, unknown> }).data ?? {};
      return { found: true, status: String(d.status ?? ''), failureReason: String(d.failure_reason ?? ''), pages: d.page_count == null ? null : Number(d.page_count), duration: d.call_duration_secs == null ? null : Number(d.call_duration_secs) };
    } catch { return null; }
  },
  verify(env, raw, header) {
    const sig = header('telnyx-signature-ed25519'), ts = header('telnyx-timestamp');
    if (!sig || !ts || !/^\d+$/.test(ts)) return false;
    if (Math.abs(Date.now() / 1000 - Number(ts)) > WEBHOOK_TOLERANCE_SECONDS) return false;
    try { return cryptoVerify(null, Buffer.from(`${ts}|${raw}`, 'utf8'), publicKey(env), Buffer.from(sig, 'base64')); } catch { return false; }
  },
  parse(raw) {
    const body = JSON.parse(raw) as { data?: Record<string, unknown> } & Record<string, unknown>;
    const d = (body.data ?? body) as Record<string, unknown>;   // older payloads have no "data" wrapper
    return { eventId: String(d.id ?? ''), type: String(d.event_type ?? ''), occurredAt: d.occurred_at ? String(d.occurred_at) : null, payload: (d.payload ?? {}) as Record<string, unknown> };
  },
  async download(_env, url) {
    if (!/^https:\/\//i.test(url)) throw new Error('The carrier gave a document link that isn’t HTTPS.');
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`The carrier’s document link returned ${res.status}.`);
    return new Uint8Array(await res.arrayBuffer());
  },
};
export { INVALID_NUMBER };

/* ---------------- Simulated carrier (development and tests) ---------------- */
/**
 * Behaves like a carrier, decided by the last four digits of the destination:
 * 0001 busy · 0002 number not in service · 0003 no answer · 0004 partial (one page short) · 0005 never reports back · anything else delivered.
 * Events go into the same queue as real webhooks.
 */
type SimFax = { status: string; failureReason: string; pages: number | null };
export const simulated = {
  faxes: new Map<string, SimFax>(),
  media: new Map<string, Uint8Array>(),
  /** Events waiting to be "delivered"; the fax engine records them like webhooks. */
  outbox: [] as CarrierEvent[],
};
const simEvent = (type: string, payload: Record<string, unknown>): CarrierEvent => ({ eventId: newId(), type, occurredAt: new Date().toISOString(), payload });

export const simulatedProvider: FaxProvider = {
  name: 'simulated',
  ready(env) { return env.ENVIRONMENT === 'development' ? { ok: true, missing: [] } : { ok: false, missing: ['FAX_PROVIDER=simulated only works in development'] }; },
  async send(_env, r) {
    const tail = r.to.slice(-4);
    if (tail === '0009') return { ok: false, refused: true, error: 'Simulated refusal: invalid destination.', retry: false, invalidNumber: true };
    const ref = `sim-${newId()}`;
    const base = { fax_id: ref, direction: 'outbound', from: r.from, to: r.to, client_state: Buffer.from(r.clientState).toString('base64') };
    simulated.outbox.push(simEvent('fax.queued', { ...base, status: 'queued' }));
    if (tail === '0005') { simulated.faxes.set(ref, { status: 'sending', failureReason: '', pages: null }); return { ok: true, ref }; }
    simulated.outbox.push(simEvent('fax.sending.started', { ...base, status: 'sending' }));
    const failure = { '0001': 'user_busy', '0002': 'receiver_unallocated_number', '0003': 'receiver_no_answer' }[tail];
    if (failure) {
      simulated.faxes.set(ref, { status: 'failed', failureReason: failure, pages: 0 });
      simulated.outbox.push(simEvent('fax.failed', { ...base, status: 'failed', failure_reason: failure }));
    } else {
      const pages = tail === '0004' ? Math.max(0, r.pages - 1) : r.pages;
      simulated.faxes.set(ref, { status: 'delivered', failureReason: '', pages });
      simulated.outbox.push(simEvent('fax.delivered', { ...base, status: 'delivered', page_count: pages, call_duration_secs: 20 + pages * 12 }));
    }
    return { ok: true, ref };
  },
  async lookup(_env, ref) {
    const f = simulated.faxes.get(ref);
    return f ? { found: true, status: f.status, failureReason: f.failureReason, pages: f.pages, duration: null } : { found: false };
  },
  verify() { return true; },
  parse(raw) { return JSON.parse(raw) as CarrierEvent; },
  async download(_env, url) {
    const b = simulated.media.get(url);
    if (!b) throw new Error('Simulated document not found.');
    return b;
  },
};

/** Queue a simulated incoming fax (development only). */
export function simulateIncoming(pdf: Uint8Array, from: string, to: string, pages: number) {
  const ref = `sim-in-${newId()}`, url = `sim:${ref}`;
  simulated.media.set(url, pdf);
  simulated.outbox.push(simEvent('fax.received', { fax_id: ref, direction: 'inbound', from, to, status: 'received', page_count: pages, media_url: url, call_duration_secs: 30 + pages * 10, partial_content: false }));
  return ref;
}

export function providerFor(env: Env): FaxProvider | null {
  if (env.FAX_PROVIDER === 'telnyx') return telnyx;
  if (env.FAX_PROVIDER === 'simulated' && env.ENVIRONMENT === 'development') return simulatedProvider;
  return null;
}
