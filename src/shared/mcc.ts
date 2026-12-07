/** Marketing Command Centre: values shared by the server and the web app. */

export const MC_PLATFORMS = [
  'Website', 'LinkedIn', 'Instagram', 'Facebook', 'YouTube', 'TikTok', 'X (Twitter)', 'Threads', 'Pinterest',
  'Newsletter', 'Podcast', 'KDP / Amazon', 'Property listings', 'Directory', 'Paid ads', 'Other',
] as const;

export const MC_CATEGORIES = [
  'Brand', 'Jurisdiction', 'Series', 'Program', 'Content series', 'Product module', 'Market', 'Initiative',
  'Portfolio', 'Property', 'Foundation', 'Other',
] as const;

export const MC_BRAND_STATUSES = ['Active', 'In development', 'Planned', 'Paused', 'Archived'] as const;
export const MC_PRIORITIES = ['Low', 'Normal', 'High', 'Critical'] as const;
export const MC_CHANNEL_STATUSES = ['Proposed', 'Setup', 'Active', 'Paused', 'Archived'] as const;
export const MC_SOCIALPILOT = ['Connected', 'Not connected', 'Not supported', 'Unknown'] as const;
export const MC_ROLES = ['Manager', 'Contributor', 'Reviewer', 'Viewer'] as const;
export const MC_LINK_RELATIONS = ['Audience', 'Related', 'Cross-promotion'] as const;

export type McRole = 'Executive' | (typeof MC_ROLES)[number];

/** How a channel reads in the channel matrix (always as words, never colour alone). */
export const MATRIX_LABEL: Record<string, string> = {
  Proposed: 'Planned', Setup: 'In development', Active: 'Active', Paused: 'Paused', Archived: 'Archived',
};

export const ROLE_HELP: Record<McRole, string> = {
  Executive: 'Final approval and all settings.',
  Manager: 'Manages brands, channels, imports and the work of the team.',
  Contributor: 'Edits channels for the brands they are assigned to; reads the rest.',
  Reviewer: 'Reads and reviews; no edits in the registry.',
  Viewer: 'Read only.',
};

/** Normalized name used to stop duplicate brands under one parent. Matches the seed in migration 0023. */
export const brandSlug = (name: string) => name.replace(/[’'.]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();

/* ---------------- Phase 2: operations ---------------- */

export const CAMPAIGN_STAGES = ['Draft', 'Proposed', 'Approved', 'In progress', 'Blocked', 'Completed', 'Cancelled', 'Archived'] as const;
export const CAMPAIGN_TYPES = ['Social', 'Email', 'Website / SEO', 'Publishing', 'Podcast / video', 'Event', 'Outreach', 'Advertising', 'Product launch', 'Directory', 'Property promotion', 'Foundation', 'Education', 'Other'] as const;
export const SENSITIVE_FLAGS = ['Legal claims', 'New jurisdiction', 'New brand identity', 'Sensitive personal material', 'Fundraising claims', 'New spend'] as const;
export const TASK_STATES = ['Backlog', 'Ready', 'In progress', 'Blocked', 'Review', 'Changes requested', 'Done', 'Cancelled'] as const;
export const OPEN_TASK_STATES: readonly string[] = ['Backlog', 'Ready', 'In progress', 'Blocked', 'Review', 'Changes requested'];
export const RECURRENCES = ['', 'Weekly', 'Every 2 weeks', 'Monthly'] as const;
export const APPROVAL_KINDS = ['Internal review', 'Compliance review', 'Final approval'] as const;
/** A deliverable's path from brief to results. Changes requested sends it back to production. */
export const DELIVERABLE_STAGES = ['Brief', 'Draft copy', 'Creative', 'Internal review', 'Compliance review', 'Final approval', 'Ready to schedule', 'Scheduled',
  'Published – unverified', 'Published – verified', 'Performance reviewed', 'Changes requested', 'Failed', 'Cancelled'] as const;
export const PRODUCTION_STAGES: readonly string[] = ['Brief', 'Draft copy', 'Creative', 'Changes requested'];
export const DONE_DELIVERABLE_STAGES: readonly string[] = ['Published – verified', 'Performance reviewed', 'Cancelled'];

/* ---------------- Phase 3: launches, assets, specialist workflows, reporting ---------------- */

/** Where a link opens, so it can be labelled ("Open in Canva"). Empty for an ordinary website. */
export function linkSource(url: string): string {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return ''; }
  const is = (d: string) => host === d || host.endsWith('.' + d);
  if (is('canva.com') || is('canva.link')) return 'Canva';
  if (is('box.com') || is('app.box.com')) return 'Box';
  if (is('drive.google.com') || is('docs.google.com')) return 'Google Drive';
  if (is('dropbox.com')) return 'Dropbox';
  if (is('socialpilot.co')) return 'SocialPilot';
  if (is('kdp.amazon.com')) return 'KDP';
  if (is('sharepoint.com') || is('onedrive.live.com')) return 'OneDrive';
  return '';
}

export const ASSET_TYPES = ['Logo', 'Colour palette', 'Font', 'Tagline', 'Photography', 'Canva template', 'Brochure', 'Website copy', 'Video', 'Book cover', 'Disclaimer', 'Folder link', 'Other'] as const;
/** Brand identity and disclaimers: only the executive approves these. */
export const EXEC_ASSET_TYPES: readonly string[] = ['Logo', 'Colour palette', 'Font', 'Tagline', 'Disclaimer'];
/** The brand identity and readiness items checked before a brand launches (each Done or Not applicable with a reason). */
export const LAUNCH_ITEMS = ['Logo', 'Colour palette', 'Typography', 'Tagline', 'Voice', 'Approved claims', 'Website', 'Assets', 'Disclaimers'] as const;

export const SPECIALIST_KINDS = ['Publishing', 'Podcast / video', 'Website / SEO', 'Email / outreach', 'Event / partnership', 'Product launch', 'Property', 'Foundation'] as const;
export type SpecialistKind = (typeof SPECIALIST_KINDS)[number];
/** Which specialist workflow a campaign type uses ('' = none). */
export const specialistKind = (campaignType: string): SpecialistKind | '' => ({
  Publishing: 'Publishing', 'Podcast / video': 'Podcast / video', 'Website / SEO': 'Website / SEO', Email: 'Email / outreach', Outreach: 'Email / outreach',
  Event: 'Event / partnership', 'Product launch': 'Product launch', 'Property promotion': 'Property', Foundation: 'Foundation',
} as Record<string, SpecialistKind>)[campaignType] ?? '';

/** Checks on each specialist workflow: [key, label, who signs: 'team' (anyone who edits the campaign) or 'executive']. */
export const SPECIALIST_CHECKS: Record<SpecialistKind, [string, string, 'team' | 'executive'][]> = {
  Publishing: [['preorderLabel', 'Posts before the listing is live are labelled as preorder', 'team']],
  'Podcast / video': [['consent', 'Guest release / consent recorded', 'team'], ['captions', 'Captions or transcript ready', 'team']],
  'Website / SEO': [['backup', 'Baseline and backup taken', 'team'], ['rollback', 'Rollback instructions written', 'team'], ['testDesktop', 'Tested on desktop', 'team'], ['testMobile', 'Tested on mobile', 'team'],
    ['testContrast', 'Contrast checked', 'team'], ['testLinks', 'Links and forms tested', 'team'], ['testAnalytics', 'Analytics and redirects tested', 'team'], ['seoReview', 'Legal claims and SEO metadata reviewed', 'team']],
  'Email / outreach': [['provenance', 'Contact provenance and consent / legal basis checked', 'team'], ['suppression', 'Suppression list applied', 'team'], ['rendering', 'Rendering, links and unsubscribe tested', 'team'],
    ['antiSpam', 'Anti-spam and privacy review for each jurisdiction', 'team']],
  'Event / partnership': [['agreements', 'Partner agreements in place', 'team'], ['registration', 'Registration tested', 'team']],
  'Product launch': [['productReady', 'Product ready', 'team'], ['legalReview', 'Legal review done', 'team'], ['websiteTested', 'Website and onboarding tested', 'team'], ['messaging', 'Messaging approved', 'team'],
    ['analyticsEvents', 'Analytics events tested', 'team'], ['supportHandoff', 'Support handoff done', 'team'], ['go', 'Go decision', 'executive']],
  Property: [['rights', 'Listing details, photos and rights verified', 'team'], ['publicDetails', 'Public details and pricing claims approved', 'executive']],
  Foundation: [['charitable', 'Charitable status verified', 'team'], ['fundraising', 'Fundraising claims approved', 'executive']],
};
