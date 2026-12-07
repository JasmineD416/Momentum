-- Marketing Command Centre, Phase 1 (foundation): the brand registry and hierarchy, channels and the channel matrix,
-- marketing roles, change history and channel imports. See the Marketing Command Centre specification (v2.0, Dec 2026).
-- The hierarchy is for internal marketing management, not a statement of legal ownership.

CREATE TABLE mc_brands (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES mc_brands(id),          -- NULL for the seven primary brands
  name TEXT NOT NULL,
  slug TEXT NOT NULL,                               -- normalized name, for duplicate checks under one parent
  category TEXT NOT NULL,                           -- Brand, Jurisdiction, Series, Program, Content series, Product module, Market, Initiative, Portfolio, Property, Foundation, Other
  status TEXT NOT NULL DEFAULT 'Planned' CHECK (status IN ('Active', 'In development', 'Planned', 'Paused', 'Archived')),
  priority TEXT NOT NULL DEFAULT 'Normal' CHECK (priority IN ('Low', 'Normal', 'High', 'Critical')),
  mandate TEXT NOT NULL DEFAULT '',
  legal_entity TEXT NOT NULL DEFAULT '',            -- only once verified
  markets TEXT NOT NULL DEFAULT '',
  practice_areas TEXT NOT NULL DEFAULT '[]',        -- JSON list; legal jurisdictions: areas authorized for marketing
  owner_id TEXT REFERENCES members(id),
  objectives TEXT NOT NULL DEFAULT '',
  tagline TEXT NOT NULL DEFAULT '',
  guidelines TEXT NOT NULL DEFAULT '',
  launch_date TEXT NOT NULL DEFAULT '',
  to_confirm TEXT NOT NULL DEFAULT '',              -- what still needs confirming (never treated as fact)
  restricted INTEGER NOT NULL DEFAULT 0,            -- 1 = executives and Properties staff only (applies to everything below it)
  legacy_brand TEXT NOT NULL DEFAULT '',            -- the older brand name on existing campaigns, tasks, expenses and email lists
  sort INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX mc_brands_unique ON mc_brands(COALESCE(parent_id, ''), slug);
CREATE INDEX mc_brands_parent ON mc_brands(parent_id, sort);

-- A record linked to more brands without copying it (e.g. a book series and its audience brand).
CREATE TABLE mc_brand_links (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL REFERENCES mc_brands(id),
  linked_brand_id TEXT NOT NULL REFERENCES mc_brands(id),
  relation TEXT NOT NULL DEFAULT 'Audience',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  UNIQUE (brand_id, linked_brand_id),
  CHECK (brand_id <> linked_brand_id)
);

-- One record per real account or property; shared accounts are one record linked to several brands.
-- Passwords are never stored: only where they are kept (password_location).
CREATE TABLE mc_channels (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  account_name TEXT NOT NULL DEFAULT '',
  handle TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  external_id TEXT NOT NULL DEFAULT '',
  owner_id TEXT REFERENCES members(id),
  backup_owner_id TEXT REFERENCES members(id),
  custodian TEXT NOT NULL DEFAULT '',               -- who holds access
  password_location TEXT NOT NULL DEFAULT '',       -- e.g. "1Password › Marketing vault"; never the password
  status TEXT NOT NULL DEFAULT 'Proposed' CHECK (status IN ('Proposed', 'Setup', 'Active', 'Paused', 'Archived')),
  verified_at TEXT,                                 -- last time someone checked the account, handle and URL
  verified_by TEXT REFERENCES members(id),
  launch_date TEXT NOT NULL DEFAULT '',
  audience TEXT NOT NULL DEFAULT '',
  cadence TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'America/Toronto',
  socialpilot TEXT NOT NULL DEFAULT 'Unknown' CHECK (socialpilot IN ('Connected', 'Not connected', 'Not supported', 'Unknown')),
  last_published TEXT NOT NULL DEFAULT '',
  next_scheduled TEXT NOT NULL DEFAULT '',
  followers INTEGER,                                -- NULL = not measured (never shown as zero)
  engagement TEXT NOT NULL DEFAULT '',
  metric_date TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  import_id TEXT,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX mc_channels_platform ON mc_channels(platform, status);
CREATE UNIQUE INDEX mc_channels_url ON mc_channels(platform, lower(url)) WHERE url <> '';
CREATE UNIQUE INDEX mc_channels_handle ON mc_channels(platform, lower(handle)) WHERE handle <> '';

CREATE TABLE mc_brand_channels (
  brand_id TEXT NOT NULL REFERENCES mc_brands(id),
  channel_id TEXT NOT NULL REFERENCES mc_channels(id),
  cadence TEXT NOT NULL DEFAULT '',                 -- this brand's posting cadence on the account, if different
  local_owner_id TEXT REFERENCES members(id),
  import_id TEXT,                                   -- set when an import made this link (so it can be undone)
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (brand_id, channel_id)
);
CREATE INDEX mc_brand_channels_channel ON mc_brand_channels(channel_id);

-- "Not applicable" in the matrix: this brand doesn't need this kind of channel (no account is made).
CREATE TABLE mc_not_applicable (
  brand_id TEXT NOT NULL REFERENCES mc_brands(id),
  platform TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (brand_id, platform)
);

-- Marketing roles. The Owner is always the executive. Without a row: administrators are managers, others contributors.
CREATE TABLE mc_roles (
  member_id TEXT PRIMARY KEY REFERENCES members(id),
  role TEXT NOT NULL CHECK (role IN ('Manager', 'Contributor', 'Reviewer', 'Viewer')),
  brand_ids TEXT NOT NULL DEFAULT '[]',             -- contributors and reviewers: the brands they work on (and everything below them)
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL
);

-- Change history for Command Centre records: who changed what, with before and after values.
CREATE TABLE mc_history (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,                        -- brand | channel | role | import
  entity_id TEXT NOT NULL,
  at TEXT NOT NULL,
  actor_id TEXT REFERENCES members(id),
  action TEXT NOT NULL,
  changes TEXT NOT NULL DEFAULT '{}'                -- {"field": [before, after]}
);
CREATE INDEX mc_history_entity ON mc_history(entity_type, entity_id, at);

CREATE TABLE mc_imports (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'channels',
  file_name TEXT NOT NULL DEFAULT '',
  rows_read INTEGER NOT NULL DEFAULT 0,
  created_count INTEGER NOT NULL DEFAULT 0,
  linked_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  undone_at TEXT,
  undone_by TEXT REFERENCES members(id)
);

/* ---------------- The approved portfolio (spec sections 01–03). Unconfirmed details are marked "to confirm". ---------------- */

CREATE TEMP TABLE seed (id TEXT, parent_id TEXT, name TEXT, category TEXT, status TEXT, mandate TEXT, markets TEXT, practice TEXT, tagline TEXT, to_confirm TEXT, restricted INTEGER, legacy TEXT, sort INTEGER);
INSERT INTO seed VALUES
 ('b-jdlaw', NULL, 'JD Law', 'Brand', 'Active', 'Legal services and jurisdictional expansion', '', '[]', 'Clarity. Compassion. Confidence.', 'Official entity name. Each jurisdiction needs its own approval before launch or advertising.', 0, 'JD&Co Law Firm', 1),
 ('b-jdpub', NULL, 'JD Publishing Inc.', 'Brand', 'Active', 'Publication production and promotion', '', '[]', '', 'Final titles and edition statuses.', 0, 'JD Publishing', 2),
 ('b-lawgirl', NULL, 'Law Girl', 'Brand', 'Active', 'Personal brand, education and media', '', '[]', '', 'Actual accounts and posting cadence.', 0, 'Law Girl', 3),
 ('b-kitchen', NULL, 'JD in the Kitchen', 'Brand', 'Active', 'Culinary content and cookbooks', '', '[]', '', '', 0, 'JD in the Kitchen', 4),
 ('b-pls', NULL, 'The Private Lender Stack', 'Brand', 'In development', 'Technology and service products', '', '[]', '', 'Product scope for several modules.', 0, 'The Private Lenders Stack', 5),
 ('b-cbpla', NULL, 'Cross-Border Private Lenders Association', 'Brand', 'Active', 'Membership, education and industry outreach', '', '[]', '', 'Official acronym and channel ownership.', 0, 'CBPLA', 6),
 ('b-holdings', NULL, 'JD Holdings Corp.', 'Brand', 'Active', 'Properties and Solterra Foundation', '', '[]', '', 'Official entity name.', 0, '', 7),

 ('b-jdlaw-on', 'b-jdlaw', 'Ontario', 'Jurisdiction', 'Active', 'Property insurance, personal injury, disability insurance and civil litigation', 'Ontario', '["Property insurance","Personal injury","Disability insurance","Civil litigation"]', '', '', 0, '', 1),
 ('b-jdlaw-ab', 'b-jdlaw', 'Alberta', 'Jurisdiction', 'Active', 'Property insurance only', 'Alberta', '["Property insurance"]', '', '', 0, '', 2),
 ('b-jdlaw-bc', 'b-jdlaw', 'British Columbia', 'Jurisdiction', 'Planned', 'Coming soon', 'British Columbia', '[]', '', 'Scope and authorization.', 0, '', 3),
 ('b-jdlaw-ca', 'b-jdlaw', 'California', 'Jurisdiction', 'Planned', 'Coming soon', 'California', '[]', '', 'Scope and authorization.', 0, '', 4),
 ('b-jdlaw-ma', 'b-jdlaw', 'Massachusetts', 'Jurisdiction', 'Planned', 'Coming soon', 'Massachusetts', '[]', '', 'Scope and authorization.', 0, '', 5),
 ('b-jdlaw-az', 'b-jdlaw', 'Arizona', 'Jurisdiction', 'Planned', 'Coming soon', 'Arizona', '[]', '', 'Scope and authorization.', 0, '', 6),

 ('b-pub-pl', 'b-jdpub', 'The Private Lender’s Series', 'Series', 'Active', 'Insurance, Licensing and Legal handbooks; The Cross-Border Private Lender’s Handbook', '', '[]', '', 'Final titles and edition statuses.', 0, '', 1),
 ('b-pub-ho', 'b-jdpub', 'The Homeowner’s Insurance Series', 'Series', 'Active', 'The Homeowner’s Insurance Handbook, its Practitioner’s Guide, Adulting 101 – Insurance, and US versions of all three', '', '[]', '', 'Final titles and edition statuses.', 0, '', 2),
 ('b-pub-lg', 'b-jdpub', 'The Law Girl Series', 'Series', 'Active', 'Law Girl’s Bump in the Road (published); Law Girl Meets Her Match; Law Girl Meets the Men of OC', '', '[]', '', 'Final titles and edition statuses.', 0, '', 3),
 ('b-pub-jk', 'b-jdpub', 'JD in the Kitchen Series', 'Series', 'Active', 'Cookbooks 1–3 (first editions published, second editions in development); Cookbook 4: Entrées; Cookbook 5: Entrées & Breads', '', '[]', '', 'Final titles and edition statuses.', 0, '', 4),

 ('b-lg-podcast', 'b-lawgirl', 'Law Girl Podcast', 'Program', 'Active', 'Podcast', '', '[]', '', 'Cadence.', 0, '', 1),
 ('b-lg-school', 'b-lawgirl', 'Law School', 'Program', 'Active', 'Education', '', '[]', '', 'Scope and cadence.', 0, '', 2),
 ('b-lg-mm', 'b-lawgirl', 'Motivation Monday', 'Content series', 'Active', 'Recurring content', '', '[]', '', 'Channels and cadence.', 0, '', 3),
 ('b-lg-ww', 'b-lawgirl', 'Wisdom Wednesday / Law Language', 'Content series', 'Active', 'Recurring content', '', '[]', '', 'Channels and cadence.', 0, '', 4),
 ('b-lg-tt', 'b-lawgirl', 'Throwback Thursday', 'Content series', 'Active', 'Recurring content', '', '[]', '', 'Channels and cadence.', 0, '', 5),
 ('b-lg-ff', 'b-lawgirl', 'Fun Friday', 'Content series', 'Active', 'Recurring content', '', '[]', '', 'Channels and cadence.', 0, '', 6),

 ('b-jk-recipes', 'b-kitchen', 'Recipe library', 'Program', 'Active', 'Recipes and culinary content', '', '[]', '', '', 0, '', 1),

 ('b-pls-regulate', 'b-pls', 'Regulate', 'Product module', 'In development', 'Licensing', '', '[]', '', '', 0, '', 1),
 ('b-pls-mitigate', 'b-pls', 'Mitigate', 'Product module', 'In development', 'Insurance risk. Two audiences (private lenders and the public), each with Canada and United States variants; Empower is the educational resource area.', '', '[]', '', 'Pricing (don’t invent it).', 0, '', 2),
 ('b-pls-automate', 'b-pls', 'Automate', 'Product module', 'In development', 'Loan documents', '', '[]', '', '', 0, '', 3),
 ('b-pls-validate', 'b-pls', 'Validate', 'Product module', 'Planned', '', '', '[]', '', 'Product scope.', 0, '', 4),
 ('b-pls-accelerate', 'b-pls', 'Accelerate', 'Product module', 'In development', 'Foreclosures', '', '[]', '', '', 0, '', 5),
 ('b-pls-liquidate', 'b-pls', 'Liquidate', 'Product module', 'Planned', '', '', '[]', '', 'Product scope.', 0, '', 6),
 ('b-pls-initiate', 'b-pls', 'Initiate', 'Product module', 'In development', 'Process servers', '', '[]', '', '', 0, '', 7),
 ('b-pls-originate', 'b-pls', 'Originate', 'Product module', 'In development', 'Loan origination', '', '[]', '', '', 0, '', 8),
 ('b-pls-litigate', 'b-pls', 'Litigate', 'Product module', 'In development', 'Legal marketplace', '', '[]', '', '', 0, '', 9),
 ('b-pls-valuate', 'b-pls', 'Valuate', 'Product module', 'Planned', '', '', '[]', '', 'Product scope.', 0, '', 10),
 ('b-pls-evaluate', 'b-pls', 'Evaluate', 'Product module', 'Planned', '', '', '[]', '', 'Product scope.', 0, '', 11),
 ('b-pls-collaborate', 'b-pls', 'Collaborate', 'Product module', 'Planned', '', '', '[]', '', 'Product scope.', 0, '', 12),
 ('b-pls-circulate', 'b-pls', 'Circulate', 'Product module', 'Planned', 'App', '', '[]', '', 'Product scope.', 0, '', 13),
 ('b-mit-lenders', 'b-pls-mitigate', 'Mitigate for private lenders', 'Market', 'In development', 'Audience: private lenders', '', '[]', '', '', 0, '', 1),
 ('b-mit-lenders-ca', 'b-mit-lenders', 'Canada', 'Market', 'In development', '', 'Canada', '[]', '', '', 0, '', 1),
 ('b-mit-lenders-us', 'b-mit-lenders', 'United States', 'Market', 'Planned', '', 'United States', '[]', '', '', 0, '', 2),
 ('b-mit-public', 'b-pls-mitigate', 'Mitigate for the public', 'Market', 'In development', 'Audience: the public', '', '[]', '', '', 0, '', 2),
 ('b-mit-public-ca', 'b-mit-public', 'Canada', 'Market', 'In development', '', 'Canada', '[]', '', '', 0, '', 1),
 ('b-mit-public-us', 'b-mit-public', 'United States', 'Market', 'Planned', '', 'United States', '[]', '', 'Readiness gate.', 0, '', 2),
 ('b-mit-empower', 'b-pls-mitigate', 'Empower', 'Program', 'In development', 'Educational resource area (free resources kept separate from paid or undecided features)', '', '[]', '', '', 0, '', 3),

 ('b-cb-lendcheck', 'b-cbpla', 'LendCheck', 'Initiative', 'Active', '', '', '[]', '', 'Whether it is an offering, publication or initiative.', 0, '', 1),
 ('b-cb-lendready', 'b-cbpla', 'LendReady', 'Initiative', 'Active', '', '', '[]', '', 'Whether it is an offering, publication or initiative.', 0, '', 2),
 ('b-cb-btb', 'b-cbpla', 'Beyond the Border', 'Initiative', 'Active', '', '', '[]', '', 'Whether it is an offering, publication or initiative.', 0, '', 3),
 ('b-cb-lens', 'b-cbpla', 'The Lending Lens', 'Initiative', 'Active', '', '', '[]', '', 'Whether it is an offering, publication or initiative.', 0, '', 4),
 ('b-cb-49', 'b-cbpla', '49th Parallel', 'Initiative', 'Active', '', '', '[]', '', 'Whether it is an offering, publication or initiative.', 0, '', 5),
 ('b-cb-dealflow', 'b-cbpla', 'Deal Flow Beyond Borders', 'Initiative', 'Active', '', '', '[]', '', 'Whether it is an offering, publication or initiative.', 0, '', 6),
 ('b-cb-members', 'b-cbpla', 'Membership development', 'Initiative', 'Active', '', '', '[]', '', '', 0, '', 7),
 ('b-cb-education', 'b-cbpla', 'Educational programs', 'Initiative', 'Active', '', '', '[]', '', '', 0, '', 8),
 ('b-cb-events', 'b-cbpla', 'Events and partnerships', 'Initiative', 'Active', '', '', '[]', '', '', 0, '', 9),

 ('b-hold-props', 'b-holdings', 'Property Portfolio', 'Portfolio', 'Active', 'Individual properties: photography, listing channels, rental promotions', '', '[]', '', 'Property names and addresses (to be supplied).', 1, '', 1),
 ('b-hold-solterra', 'b-holdings', 'Solterra Foundation', 'Foundation', 'Active', 'Independent identity: website, charitable initiatives, fundraising, events, partnerships and social channels', '', '[]', '', 'Charitable status before fundraising claims.', 0, '', 2);

INSERT INTO mc_brands (id, parent_id, name, slug, category, status, mandate, markets, practice_areas, tagline, to_confirm, restricted, legacy_brand, sort, created_at, updated_at)
SELECT id, parent_id, name, lower(trim(replace(replace(replace(name, '’', ''), '''', ''), '.', ''))), category, status, mandate, markets, practice, tagline, to_confirm, restricted, legacy, sort,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM seed ORDER BY parent_id IS NOT NULL, rowid;

INSERT INTO mc_brand_links (id, brand_id, linked_brand_id, relation, created_at) VALUES
 ('bl-pub-pl-pls', 'b-pub-pl', 'b-pls', 'Audience', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 ('bl-pub-pl-cb', 'b-pub-pl', 'b-cbpla', 'Audience', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 ('bl-pub-ho-law', 'b-pub-ho', 'b-jdlaw', 'Audience', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 ('bl-pub-ho-mit', 'b-pub-ho', 'b-pls-mitigate', 'Audience', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 ('bl-pub-lg', 'b-pub-lg', 'b-lawgirl', 'Audience', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 ('bl-pub-jk', 'b-pub-jk', 'b-kitchen', 'Audience', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

DROP TABLE seed;
