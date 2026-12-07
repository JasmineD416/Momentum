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
