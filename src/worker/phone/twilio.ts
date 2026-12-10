import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Twilio signs every webhook with the account's Auth Token: base64(HMAC-SHA1(token, the full URL it requested followed by
 * each form field's name and value, sorted by name)). See Twilio's "Webhooks security" docs.
 */
export function twilioSignature(authToken: string, url: string, params: [string, string][]) {
  const sorted = [...params].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return createHmac('sha1', authToken).update(Buffer.from(url + sorted.map(([k, v]) => k + v).join(''), 'utf8')).digest('base64');
}

/** True when `sig` (the X-Twilio-Signature header) matches the request. Twilio's voice webhooks are form posts. */
export function twilioVerify(authToken: string | undefined, url: string, raw: string, sig: string | undefined) {
  if (!authToken || !sig) return false;
  const params = /^\s*\{/.test(raw) ? [] : [...new URLSearchParams(raw)];
  const want = Buffer.from(twilioSignature(authToken, url, params)), got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}
