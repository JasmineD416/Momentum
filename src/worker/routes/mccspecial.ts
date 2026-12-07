import { z } from 'zod';
import { SPECIALIST_CHECKS, specialistKind, type SpecialistKind } from '../../shared/mcc';
import { httpsUrl, optDate, text } from '../util';

/**
 * Specialist workflows (spec section 14 and 15): the extra details and sign-offs a campaign of a given type carries, and the
 * checks that must pass before any of its content is scheduled. Production of books stays in the Publishing Studio; a
 * publishing campaign links to the edition there.
 */

type Row = Record<string, unknown>;
export type Check = { by: string; byName: string; at: string; note: string };
export type Specialist = { kind: SpecialistKind; fields: Record<string, unknown>; checks: Record<string, Check> };

const num = z.number().int().min(0).nullable().default(null);
export const FIELDS: Record<SpecialistKind, z.ZodObject<z.ZodRawShape>> = {
  Publishing: z.object({ editionId: z.string().nullable().default(null), notes: text(1000) }),
  'Podcast / video': z.object({ episodeNumber: text(20), guest: text(160), recordingDate: optDate, masterAssetLink: httpsUrl, distributionLinks: text(1000) }),
  'Website / SEO': z.object({ pageUrl: httpsUrl, targetKeyword: text(160), baseline: text(500), screenshotsLink: httpsUrl, monitoring: text(500) }),
  'Email / outreach': z.object({ segment: text(300), directory: text(160), results: text(1000) }),
  'Event / partnership': z.object({ partner: text(200), eventDate: optDate, venue: text(200), registrationUrl: httpsUrl, attendees: num, results: text(1000) }),
  'Product launch': z.object({
    product: text(160), targetMarket: text(200), valueProposition: text(1000),
    pricingStatus: z.enum(['Pending', 'Approved', 'Free resource']).default('Pending'), pricing: text(300),
    readinessOwnerId: z.string().nullable().default(null), landingPage: httpsUrl, postLaunchReview: optDate,
  }).refine(v => v.pricingStatus === 'Approved' || !v.pricing, { message: 'Record pricing only once it is approved; leave it blank while pending.', path: ['pricing'] }) as unknown as z.ZodObject<z.ZodRawShape>,
  Property: z.object({ listingUrl: httpsUrl, inquiries: num, notes: text(1000) }),
  Foundation: z.object({ partners: text(500), impact: text(1000) }),
};

export async function loadSpecialist(db: D1Database, campaignId: string, campaignType: string): Promise<(Specialist & { rev: number }) | null> {
  const kind = specialistKind(campaignType);
  if (!kind) return null;
  const r = await db.prepare('SELECT * FROM mc_specialist WHERE campaign_id = ?').bind(campaignId).first<Row>();
  let d: Partial<Specialist> = {};
  try { d = r ? JSON.parse(String(r.details)) : {}; } catch { d = {}; }
  // If the campaign type changed, keep only what still applies.
  const same = r?.kind === kind;
  const fields = FIELDS[kind].safeParse(same ? d.fields ?? {} : {});
  const keys = new Set(SPECIALIST_CHECKS[kind].map(([k]) => k));
  const checks = Object.fromEntries(Object.entries(same ? d.checks ?? {} : {}).filter(([k]) => keys.has(k)));
  return { kind, fields: fields.success ? fields.data : (FIELDS[kind].parse({}) as Record<string, unknown>), checks, rev: Number(r?.rev ?? 0) };
}

/** What a specialist campaign still needs before its content may be scheduled. */
export async function specialistProblems(db: D1Database, campaign: { id: string; campaign_type?: unknown }): Promise<string[]> {
  const sp = await loadSpecialist(db, campaign.id, String(campaign.campaign_type ?? ''));
  if (!sp) return [];
  const out: string[] = [];
  const has = (k: string) => !!sp.checks[k];
  const missing = (keys: string[]) => SPECIALIST_CHECKS[sp.kind].filter(([k]) => keys.includes(k) && !has(k)).map(([, l]) => l.toLowerCase());
  const f = sp.fields;
  switch (sp.kind) {
    case 'Publishing': {
      if (!f.editionId) { out.push('Link the edition from the Publishing Studio.'); break; }
      const live = await db.prepare("SELECT COUNT(*) AS n FROM pub_formats WHERE edition_id = ? AND status = 'Live' AND url <> ''").bind(f.editionId).first<{ n: number }>();
      if (!Number(live?.n) && !has('preorderLabel')) out.push('The listing isn’t verified live in the Publishing Studio. Wait for it, or confirm the posts are labelled as preorder.');
      break;
    }
    case 'Podcast / video': {
      const need = ['captions', ...(f.guest ? ['consent'] : [])];
      const m = missing(need);
      if (m.length) out.push(`Before publishing: ${m.join('; ')}.`);
      break;
    }
    case 'Product launch': {
      const m = missing(SPECIALIST_CHECKS['Product launch'].map(([k]) => k).filter(k => k !== 'go'));
      if (m.length) out.push(`Launch readiness: ${m.join('; ')}.`);
      if (!has('go')) out.push('No go decision recorded by the executive.');
      break;
    }
    default: {
      const m = missing(SPECIALIST_CHECKS[sp.kind].map(([k]) => k));
      if (m.length) out.push(`${sp.kind}: ${m.join('; ')}.`);
    }
  }
  return out;
}
