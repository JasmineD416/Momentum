import type { Context } from 'hono';
import { REVIEW_BASES, basisInfo, impliedUntil, type ConsentBasis, type EmailBrandInfo } from '../../shared/email';
import type { AppEnv, Env, Member } from '../env';
import { hasDivision } from '../policy';
import { fail, newId, nowIso } from '../util';

/* ---------------- Brands ---------------- */
export type BrandRow = EmailBrandInfo & { mcBrandId: string | null; campaignBrand: string; frequencyDays: number; licenseeIds: string[]; sort: number; rev: number };

export async function loadBrands(db: D1Database): Promise<BrandRow[]> {
  const { results } = await db.prepare('SELECT * FROM email_brands ORDER BY sort, name').all<Record<string, unknown>>();
  return results.map(r => ({
    id: String(r.id), name: String(r.name), division: String(r.division), status: String(r.status), legalName: String(r.legal_name),
    mcBrandId: (r.mc_brand_id as string) ?? null, campaignBrand: String(r.campaign_brand), frequencyDays: Number(r.frequency_days),
    licenseeIds: JSON.parse(String(r.licensee_ids || '[]')), sort: Number(r.sort), rev: Number(r.rev),
  }));
}
export const canUseBrand = (m: Member, b: { division: string }) => hasDivision(m, 'marketing') && hasDivision(m, b.division);

/** The brand, if this person may use its list; 404 for an unknown brand, 403 without access. */
export async function requireBrand(c: Context<AppEnv>, id: string) {
  const b = (await loadBrands(c.env.DB)).find(x => x.id === id);
  if (!b) fail(404, 'No such list.');
  if (!canUseBrand(c.get('member'), b!)) fail(403, 'You don’t have access to this entity’s email list.');
  return b!;
}
export async function brandName(db: D1Database, id: string) {
  return (await db.prepare('SELECT name FROM email_brands WHERE id = ?').bind(id).first<{ name: string }>())?.name ?? id;
}

/* ---------------- Consent evidence ---------------- */
export type Evidence = {
  basis: ConsentBasis; consentDate: string; method: string; notes: string;
  sourceUrl?: string; requestWording?: string; relevanceNote?: string; noSolicitationChecked?: boolean; ip?: string; userAgent?: string; importId?: string | null;
};

/** What is missing from the evidence for this basis, or '' if it is enough. */
export function evidenceProblem(e: Evidence) {
  if (e.basis === 'implied_published') {
    if (!/^https:\/\/\S+$/i.test(e.sourceUrl ?? '')) return 'Published addresses need the https:// link of the page where the address is published.';
    if (!e.noSolicitationChecked) return 'Confirm the page doesn’t say the person doesn’t want unsolicited email.';
  }
  if (REVIEW_BASES.includes(e.basis) && (e.relevanceNote ?? '').trim().length < 5) return 'Say how your emails relate to their business role (the relevance note).';
  if (e.basis === 'express_oral' && e.notes.trim().length < 5) return 'Record what was said and by whom for oral consent.';
  return '';
}

/**
 * Statements that record consent for one brand: an evidence row (append-only), the subscription, and a consent-log entry.
 * Published and disclosed addresses start as “Needs review” and aren’t emailed until a reviewer approves them.
 */
export function consentStatements(db: D1Database, x: { subscriberId: string; brand: string; actorId: string | null; source: string; change: 'subscribed' | 'resubscribed' | 'basis_changed'; fromValue?: string }, e: Evidence) {
  const t = nowIso(), evId = newId();
  const info = basisInfo(e.basis)!, until = impliedUntil(e.basis, e.consentDate);
  return [
    db.prepare(`INSERT INTO consent_evidence (id, subscriber_id, brand, basis, obtained_at, obtained_by, method, source_url, request_wording, ip, user_agent, relevance_note, no_solicitation_checked, expires_at, import_id, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(evId, x.subscriberId, x.brand, e.basis, e.consentDate, x.actorId, e.method, e.sourceUrl ?? '', e.requestWording ?? '', e.ip ?? '', (e.userAgent ?? '').slice(0, 300),
        e.relevanceNote ?? '', e.noSolicitationChecked ? 1 : 0, until || null, e.importId ?? null, e.notes.slice(0, 1000), t),
    db.prepare(`INSERT INTO subscriptions (subscriber_id, brand, status, consent_type, consent_date, consent_source, implied_until, import_id, consent_basis, consent_review, latest_evidence_id, created_at, updated_at)
      VALUES (?, ?, 'Subscribed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (subscriber_id, brand) DO UPDATE SET status = 'Subscribed', consent_type = excluded.consent_type, consent_date = excluded.consent_date, consent_source = excluded.consent_source,
        implied_until = excluded.implied_until, consent_basis = excluded.consent_basis, consent_review = excluded.consent_review, reviewed_by = NULL, reviewed_at = NULL,
        latest_evidence_id = excluded.latest_evidence_id, unsubscribed_at = NULL, unsubscribe_source = '', updated_at = excluded.updated_at`)
      .bind(x.subscriberId, x.brand, info.type, e.consentDate, e.notes.slice(0, 300), until, e.importId ?? null, e.basis, info.review ? 'Needs review' : 'Not needed', evId, t, t),
    logStatement(db, { subscriberId: x.subscriberId, brand: x.brand, change: x.change, from: x.fromValue ?? '', to: e.basis, source: x.source, actorId: x.actorId }),
  ];
}

export function logStatement(db: D1Database, l: { subscriberId: string; brand: string; change: string; from?: string; to?: string; source: string; actorId?: string | null; mailingId?: string | null }) {
  return db.prepare('INSERT INTO consent_log (id, subscriber_id, brand, change, from_value, to_value, source, actor_id, mailing_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(newId(), l.subscriberId, l.brand, l.change, l.from ?? '', l.to ?? '', l.source, l.actorId ?? null, l.mailingId || null, nowIso());
}

/* ---------------- Unsubscribe ---------------- */
/**
 * Unsubscribe from one brand only. Safe to repeat. Records it in the consent log and on the mailing, and when the
 * person is no longer on any list, marks their linked marketing contact as Unsubscribed.
 */
export async function unsubscribe(env: Env, u: { subscriberId: string; brand: string; mailingId?: string; label: string; source: string; actorId?: string | null }) {
  const db = env.DB, t = nowIso();
  const r = await db.prepare("UPDATE subscriptions SET status = 'Unsubscribed', unsubscribed_at = ?, unsubscribe_source = ?, updated_at = ? WHERE subscriber_id = ? AND brand = ? AND status = 'Subscribed'")
    .bind(t, u.label, t, u.subscriberId, u.brand).run();
  if (!r.meta.changes) return false;
  const stmts = [logStatement(db, { subscriberId: u.subscriberId, brand: u.brand, change: 'unsubscribed', from: 'Subscribed', to: 'Unsubscribed', source: u.source, actorId: u.actorId, mailingId: u.mailingId })];
  if (u.mailingId) stmts.push(
    db.prepare('UPDATE mailing_recipients SET unsubscribed = 1 WHERE mailing_id = ? AND subscriber_id = ? AND unsubscribed = 0').bind(u.mailingId, u.subscriberId),
    db.prepare('UPDATE mailings SET unsubscribe_count = unsubscribe_count + changes() WHERE id = ?').bind(u.mailingId),
  );
  stmts.push(db.prepare(`UPDATE mk_contacts SET email_permission = 'Unsubscribed', updated_at = ?2, rev = rev + 1
    WHERE id = (SELECT contact_id FROM subscribers WHERE id = ?1) AND email_permission = 'Granted'
    AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE subscriber_id = ?1 AND status = 'Subscribed')`).bind(u.subscriberId, t));
  await db.batch(stmts);
  return true;
}
