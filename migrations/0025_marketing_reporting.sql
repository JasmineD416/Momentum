-- Marketing Command Centre, Phase 3: brand launch gates, the asset library, specialist workflows, staff capacity and monthly reports.
-- Dashboards, workload and budget are worked out from existing records; only what can't be derived is stored here.

-- Brand launch tracker. A brand moves from Planned or In development to Active only when its launch is approved here.
CREATE TABLE mc_launches (
  brand_id TEXT PRIMARY KEY REFERENCES mc_brands(id),
  checklist TEXT NOT NULL DEFAULT '{}',             -- JSON: { "Logo": { "state": "Done" | "Not applicable", "assetId", "note", "by", "at" }, ... }
  channel_plan TEXT NOT NULL DEFAULT '',            -- channels, cadence, owners and shared-account decisions
  licensing_ref TEXT NOT NULL DEFAULT '',           -- legal jurisdictions: licence / authorization reference (no documents or numbers that are secret)
  entity_name TEXT NOT NULL DEFAULT '',             -- legal jurisdictions: the verified entity that may advertise there
  advertising_note TEXT NOT NULL DEFAULT '',        -- legal jurisdictions: advertising rules reviewed and what they require
  legal_cleared_by TEXT REFERENCES members(id),     -- the executive's recorded legal clearance (licensing, practice areas, entity, advertising)
  legal_cleared_at TEXT,
  ready_by TEXT REFERENCES members(id),             -- the manager's readiness review, submitted for approval
  ready_at TEXT,
  approved_by TEXT REFERENCES members(id),          -- the executive's launch approval
  approved_at TEXT,
  first_review_date TEXT NOT NULL DEFAULT '',       -- first performance review after launch
  notes TEXT NOT NULL DEFAULT '',
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);

-- Brand asset library: approved logos, colours, fonts, taglines, photography, templates, disclaimers and folder links.
-- Files stay where they are (Letterhead & logos, Canva, Box); the library records the link, version, rights and approval.
CREATE TABLE mc_assets (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  asset_type TEXT NOT NULL,
  link TEXT NOT NULL DEFAULT '',                    -- https link (Canva, Box, website)
  team_doc_id TEXT REFERENCES team_docs(id),        -- or a file already in Letterhead & logos / Team documents
  version INTEGER NOT NULL DEFAULT 1,
  owner_id TEXT REFERENCES members(id),
  status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Approved', 'Archived')),
  approved_by TEXT REFERENCES members(id),
  approved_at TEXT,
  usage_rights TEXT NOT NULL DEFAULT '',            -- who may use it, where, and any licence terms
  expires_on TEXT NOT NULL DEFAULT '',              -- licence or rights expiry
  notes TEXT NOT NULL DEFAULT '',
  archived_reason TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE mc_asset_brands (
  asset_id TEXT NOT NULL REFERENCES mc_assets(id),
  brand_id TEXT NOT NULL REFERENCES mc_brands(id),
  PRIMARY KEY (asset_id, brand_id)
);
CREATE INDEX mc_asset_brands_brand ON mc_asset_brands(brand_id);
CREATE TABLE mc_asset_versions (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES mc_assets(id),
  version INTEGER NOT NULL,
  link TEXT NOT NULL DEFAULT '',
  team_doc_id TEXT REFERENCES team_docs(id),
  note TEXT NOT NULL DEFAULT '',
  approved_by TEXT REFERENCES members(id),          -- kept with the version it applied to
  approved_at TEXT,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  UNIQUE (asset_id, version)
);

-- Specialist workflow details for a campaign (publishing, podcast, website, email, events, product launches, properties, foundation).
-- The kind follows the campaign type. Sign-offs inside details record who and when.
CREATE TABLE mc_specialist (
  campaign_id TEXT PRIMARY KEY REFERENCES campaigns(id),
  kind TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '{}',
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);

-- Weekly hours each person has for marketing work; workload compares remaining estimated effort with this.
CREATE TABLE mc_capacity (
  member_id TEXT PRIMARY KEY REFERENCES members(id),
  weekly_hours REAL NOT NULL CHECK (weekly_hours >= 0 AND weekly_hours <= 80),
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL
);

-- Monthly reports. The snapshot is worked out from live records while the report is a draft and frozen once submitted;
-- later edits to campaigns or tasks never change a submitted or approved report.
CREATE TABLE mc_reports (
  id TEXT PRIMARY KEY,
  period TEXT NOT NULL UNIQUE,                      -- YYYY-MM
  status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Submitted', 'Approved', 'Returned')),
  summary TEXT NOT NULL DEFAULT '',
  risks TEXT NOT NULL DEFAULT '',
  decisions TEXT NOT NULL DEFAULT '',
  next_plan TEXT NOT NULL DEFAULT '',
  snapshot TEXT NOT NULL DEFAULT '{}',
  generated_at TEXT NOT NULL,
  submitted_by TEXT REFERENCES members(id),
  submitted_at TEXT,
  decided_by TEXT REFERENCES members(id),
  decided_at TEXT,
  decision_comment TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);

-- More starting templates, generic and editable (the spec's specialist workflows).
INSERT INTO mc_templates (id, name, kind, description, items, active, created_at, updated_at) VALUES
 ('tpl-book', 'Book launch', 'campaign', 'Launch marketing for an edition tracked in the Publishing Studio. Production stays in the Studio.',
  '[{"key":"listing","title":"Verify the live listing (or label posts as preorder)","offsetDays":0,"effortHours":1,"required":true,"dependsOn":[],"criteria":"Listing link recorded in the Studio"},
    {"key":"assets","title":"Prepare launch assets (cover, quotes, graphics)","offsetDays":3,"effortHours":4,"required":true,"dependsOn":[],"criteria":"Assets approved in the asset library"},
    {"key":"email","title":"Newsletter announcement","offsetDays":7,"effortHours":3,"required":true,"dependsOn":["listing","assets"],"criteria":"Mailing approved"},
    {"key":"social","title":"Social posts for each linked brand","offsetDays":7,"effortHours":4,"required":true,"dependsOn":["listing","assets"],"criteria":"Deliverables scheduled"},
    {"key":"web","title":"Website update","offsetDays":7,"effortHours":2,"required":false,"dependsOn":["listing"],"criteria":"Public page verified"},
    {"key":"results","title":"30-day results","offsetDays":37,"effortHours":1,"required":true,"dependsOn":["email","social"],"criteria":"Results recorded with source; unavailable figures marked unavailable"}]', 1, '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z'),
 ('tpl-product', 'Product launch', 'campaign', 'Readiness, go/no-go and post-launch review for a product or module launch.',
  '[{"key":"define","title":"Define product, market and value proposition","offsetDays":0,"effortHours":3,"required":true,"dependsOn":[],"criteria":"Recorded on the campaign; pricing approved or marked pending"},
    {"key":"legal","title":"Legal review of messaging and claims","offsetDays":5,"effortHours":2,"required":true,"dependsOn":["define"],"criteria":"Compliance review recorded"},
    {"key":"landing","title":"Landing page, onboarding and FAQ","offsetDays":10,"effortHours":8,"required":true,"dependsOn":["define"],"criteria":"Staged and tested"},
    {"key":"analytics","title":"Analytics events and support handoff","offsetDays":12,"effortHours":2,"required":true,"dependsOn":["landing"],"criteria":"Events tested; support briefed"},
    {"key":"content","title":"Launch assets, email and social plan","offsetDays":12,"effortHours":6,"required":true,"dependsOn":["legal"],"criteria":"Deliverables approved"},
    {"key":"go","title":"Go / no-go decision","offsetDays":14,"effortHours":1,"required":true,"dependsOn":["legal","landing","analytics","content"],"criteria":"Decision recorded by the executive"},
    {"key":"verify","title":"Launch verification","offsetDays":15,"effortHours":1,"required":true,"dependsOn":["go"],"criteria":"Public pages and posts verified"},
    {"key":"review","title":"Post-launch review and backlog","offsetDays":45,"effortHours":2,"required":true,"dependsOn":["verify"],"criteria":"Results and backlog recorded"}]', 1, '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z'),
 ('tpl-event', 'Event or partnership', 'campaign', 'From proposal to attendee follow-up and results.',
  '[{"key":"agree","title":"Agreements with partners","offsetDays":0,"effortHours":2,"required":true,"dependsOn":[],"criteria":"Agreement recorded on the campaign"},
    {"key":"register","title":"Registration page","offsetDays":5,"effortHours":3,"required":true,"dependsOn":["agree"],"criteria":"Registration link tested"},
    {"key":"promo","title":"Promotional plan and posts","offsetDays":7,"effortHours":4,"required":true,"dependsOn":["register"],"criteria":"Deliverables scheduled"},
    {"key":"remind","title":"Reminders to registrants","offsetDays":20,"effortHours":1,"required":true,"dependsOn":["register"],"criteria":"Reminder sent"},
    {"key":"deliver","title":"Deliver the event","offsetDays":25,"effortHours":6,"required":true,"dependsOn":["promo"],"criteria":"Event held"},
    {"key":"follow","title":"Attendee follow-up and results","offsetDays":28,"effortHours":2,"required":true,"dependsOn":["deliver"],"criteria":"Follow-up sent; results recorded"}]', 1, '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z'),
 ('tpl-property', 'Property listing', 'campaign', 'Authorized listing promotion. Keep private details out of shared records.',
  '[{"key":"rights","title":"Verify listing details, photos and rights","offsetDays":0,"effortHours":2,"required":true,"dependsOn":[],"criteria":"Rights verified on the campaign"},
    {"key":"copy","title":"Photography and listing copy","offsetDays":5,"effortHours":4,"required":true,"dependsOn":["rights"],"criteria":"Copy and photos linked"},
    {"key":"approve","title":"Approve public details and pricing claims","offsetDays":7,"effortHours":1,"required":true,"dependsOn":["copy"],"criteria":"Approved by the executive"},
    {"key":"publish","title":"Publish to authorized channels","offsetDays":8,"effortHours":1,"required":true,"dependsOn":["approve"],"criteria":"Listing URL recorded"},
    {"key":"inquiries","title":"Record inquiries (totals only)","offsetDays":30,"effortHours":1,"required":true,"dependsOn":["publish"],"criteria":"Aggregate inquiries recorded"}]', 1, '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z'),
 ('tpl-foundation', 'Foundation campaign', 'campaign', 'Charitable status and fundraising claims verified before anything is published.',
  '[{"key":"status","title":"Verify charitable status","offsetDays":0,"effortHours":1,"required":true,"dependsOn":[],"criteria":"Verification recorded on the campaign"},
    {"key":"claims","title":"Approve fundraising claims","offsetDays":3,"effortHours":1,"required":true,"dependsOn":["status"],"criteria":"Approved by the executive"},
    {"key":"content","title":"Campaign content and partners","offsetDays":7,"effortHours":4,"required":true,"dependsOn":["claims"],"criteria":"Deliverables approved"},
    {"key":"impact","title":"Impact reporting","offsetDays":40,"effortHours":2,"required":true,"dependsOn":["content"],"criteria":"Impact recorded; donations only as permitted"}]', 1, '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z');
