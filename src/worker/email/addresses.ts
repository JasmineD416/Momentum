import { promises as dns } from 'node:dns';
import { isEmailAddress } from '../../shared/email';

/**
 * Free address checks: syntax, throwaway-mail domains, role addresses, and whether the domain can receive mail
 * (an MX record, or failing that an A record). No paid validation service and no contact data leaves Momentum
 * except the domain name in a DNS lookup.
 */
export type AddressStatus = 'Valid' | 'Risky' | 'Invalid' | 'Unchecked';
export type AddressCheck = { status: AddressStatus; note: string };

const DISPOSABLE = new Set(['mailinator.com', 'guerrillamail.com', 'guerrillamail.net', '10minutemail.com', 'tempmail.com', 'temp-mail.org', 'yopmail.com', 'trashmail.com', 'getnada.com',
  'sharklasers.com', 'dispostable.com', 'maildrop.cc', 'throwawaymail.com', 'fakeinbox.com', 'mintemail.com', 'mohmal.com', 'emailondeck.com', 'tempail.com', 'moakt.com', 'burnermail.io']);
const ROLE = /^(info|admin|office|contact|sales|support|hello|enquiries|inquiries|reception|team|marketing|billing|accounts|hr|careers|jobs|webmaster|postmaster|noreply|no-reply)@/i;

/** Replaceable in tests; returns true if the domain accepts mail, false if it can't, null if the lookup failed. */
export const addressDeps = {
  /** DNS lookups are skipped in development unless this is set (tests). */
  forceLookups: false,
  domainAcceptsMail: async (domain: string): Promise<boolean | null> => {
    const missing = (e: unknown) => ['ENOTFOUND', 'ENODATA', 'NXDOMAIN'].includes((e as { code?: string }).code ?? '');
    try {
      const mx = await withTimeout(dns.resolveMx(domain));
      if (mx.some(r => r.exchange && r.exchange !== '.')) return true;
      if (mx.length) return false; // "null MX": the domain says it takes no mail
    } catch (e) { if (!missing(e)) return null; }
    try { return (await withTimeout(dns.resolve4(domain))).length > 0; } catch (e) { return missing(e) ? false : null; }
  },
};
const withTimeout = <T>(p: Promise<T>) => Promise.race([p, new Promise<T>((_, no) => setTimeout(() => no(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), 4000))]);

const cache = new Map<string, { ok: boolean | null; at: number }>();
async function domainOk(domain: string) {
  const hit = cache.get(domain);
  if (hit && Date.now() - hit.at < 24 * 60 * 60 * 1000) return hit.ok;
  const ok = await addressDeps.domainAcceptsMail(domain);
  if (ok !== null) cache.set(domain, { ok, at: Date.now() });
  return ok;
}

/** Check many addresses, looking each domain up once. */
export async function checkAddresses(emails: string[], lookups = true): Promise<Map<string, AddressCheck>> {
  const out = new Map<string, AddressCheck>();
  const domains = [...new Set(emails.filter(isEmailAddress).map(e => e.split('@')[1].toLowerCase()))];
  const ok = new Map<string, boolean | null>();
  if (lookups) {
    for (let i = 0; i < domains.length; i += 20) {
      const part = domains.slice(i, i + 20);
      const res = await Promise.all(part.map(d => (DISPOSABLE.has(d) ? Promise.resolve(true) : domainOk(d))));
      part.forEach((d, j) => ok.set(d, res[j]));
    }
  }
  for (const e of emails) {
    const d = e.split('@')[1]?.toLowerCase() ?? '';
    if (!isEmailAddress(e)) out.set(e, { status: 'Invalid', note: 'Not a valid email address' });
    else if (DISPOSABLE.has(d)) out.set(e, { status: 'Invalid', note: 'Throwaway email service' });
    else if (lookups && ok.get(d) === false) out.set(e, { status: 'Invalid', note: 'The domain doesn’t accept email' });
    else if (ROLE.test(e)) out.set(e, { status: 'Risky', note: 'Shared role address (info@, office@ …)' });
    else out.set(e, lookups && ok.get(d) === true ? { status: 'Valid', note: '' } : { status: 'Unchecked', note: lookups ? 'Domain lookup didn’t answer' : '' });
  }
  return out;
}
