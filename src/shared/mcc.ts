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
