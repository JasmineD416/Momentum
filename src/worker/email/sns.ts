import { createVerify } from 'node:crypto';

/**
 * Amazon SNS message signatures. Every notification is signed by AWS; the signing certificate is fetched only from
 * https://sns.<region>.amazonaws.com and cached. Without this check anyone who learned the webhook URL could forge
 * bounces and complaints and block real contacts.
 */
export type SnsMessage = {
  Type?: string; MessageId?: string; TopicArn?: string; Subject?: string; Message?: string; Timestamp?: string; Token?: string; SubscribeURL?: string;
  SignatureVersion?: string; Signature?: string; SigningCertURL?: string;
};

/** Replaceable in tests. */
export const snsDeps = {
  fetchCert: async (url: string) => {
    const res = await fetch(url, { redirect: 'error' });
    if (!res.ok) throw new Error(`Certificate fetch failed: ${res.status}`);
    return res.text();
  },
};
const certs = new Map<string, { pem: string; at: number }>();

export function certUrlAllowed(raw: string) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(u.hostname) && u.port === '' && /\.pem$/.test(u.pathname) && !u.username && !u.password;
  } catch { return false; }
}

/** The exact text AWS signs, for each message type. */
export function stringToSign(m: SnsMessage) {
  const keys = m.Type === 'Notification'
    ? ['Message', 'MessageId', ...(m.Subject !== undefined ? ['Subject'] : []), 'Timestamp', 'TopicArn', 'Type']
    : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  return keys.map(k => `${k}\n${(m as Record<string, string>)[k] ?? ''}\n`).join('');
}

export async function verifySns(m: SnsMessage): Promise<boolean> {
  if (!m.Signature || !m.SigningCertURL || !m.Type || !m.MessageId) return false;
  if (!['Notification', 'SubscriptionConfirmation', 'UnsubscribeConfirmation'].includes(m.Type)) return false;
  const algo = m.SignatureVersion === '2' ? 'RSA-SHA256' : m.SignatureVersion === '1' ? 'RSA-SHA1' : '';
  if (!algo || !certUrlAllowed(m.SigningCertURL)) return false;
  // Refuse messages over a day old (SNS retries well within that); repeats inside the window are dropped by MessageId.
  const ts = Date.parse(m.Timestamp ?? '');
  if (!ts || Math.abs(Date.now() - ts) > 24 * 60 * 60 * 1000) return false;
  let cached = certs.get(m.SigningCertURL);
  if (!cached || Date.now() - cached.at > 24 * 60 * 60 * 1000) {
    try { cached = { pem: await snsDeps.fetchCert(m.SigningCertURL), at: Date.now() }; } catch { return false; }
    if (!/-----BEGIN (CERTIFICATE|PUBLIC KEY)-----/.test(cached.pem)) return false;
    certs.set(m.SigningCertURL, cached);
  }
  try { return createVerify(algo).update(stringToSign(m), 'utf8').verify(cached.pem, m.Signature, 'base64'); } catch { return false; }
}

export const clearSnsCache = () => certs.clear();
