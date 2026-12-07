-- Marketing Command Centre, Phase 2 (operations): the campaign lifecycle, the task engine with dependencies and templates,
-- content briefs and channel deliverables with versioned approvals, notices, and approval settings.

/* ---------------- Campaigns: the existing table gains the lifecycle and proposal fields ---------------- */
-- stage is the lifecycle: Draft, Proposed, Approved, In progress, Blocked, Completed, Cancelled, Archived.
-- The older status column stays as a summary that older pages read (kept in step by the trigger below).
ALTER TABLE campaigns ADD COLUMN stage TEXT NOT NULL DEFAULT 'Draft';
ALTER TABLE campaigns ADD COLUMN campaign_type TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN audience TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN market TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN practice_area TEXT NOT NULL DEFAULT '';     -- legal campaigns: must be authorized for every jurisdiction linked
ALTER TABLE campaigns ADD COLUMN priority TEXT NOT NULL DEFAULT 'Normal';
ALTER TABLE campaigns ADD COLUMN supervisor_id TEXT REFERENCES members(id);
ALTER TABLE campaigns ADD COLUMN metric TEXT NOT NULL DEFAULT '';            -- what is measured, with its definition
ALTER TABLE campaigns ADD COLUMN baseline TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN target TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN expected_deliverables TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN sensitive TEXT NOT NULL DEFAULT '[]';       -- JSON: legal claims, new jurisdiction, new spend, ...
ALTER TABLE campaigns ADD COLUMN blocked_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN cancel_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN approved_by TEXT REFERENCES members(id);
ALTER TABLE campaigns ADD COLUMN approved_at TEXT;
ALTER TABLE campaigns ADD COLUMN actual_results TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN lessons TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN follow_up TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN close_exception TEXT NOT NULL DEFAULT '';   -- why it closed with work still open (executive only)
ALTER TABLE campaigns ADD COLUMN closed_by TEXT REFERENCES members(id);
ALTER TABLE campaigns ADD COLUMN closed_at TEXT;
ALTER TABLE campaigns ADD COLUMN updated_by TEXT REFERENCES members(id);

-- Existing campaigns: planned ones go to the approval queue; running ones carry on.
UPDATE campaigns SET stage = CASE status WHEN 'Planned' THEN 'Proposed' WHEN 'Active' THEN 'In progress' WHEN 'Paused' THEN 'Blocked'
  WHEN 'Completed' THEN 'Completed' ELSE 'Cancelled' END;
UPDATE campaigns SET blocked_reason = 'Paused before the Command Centre' WHERE stage = 'Blocked';
UPDATE campaigns SET cancel_reason = 'Cancelled before the Command Centre' WHERE stage = 'Cancelled';

CREATE TRIGGER campaigns_stage_status AFTER UPDATE OF stage ON campaigns BEGIN
  UPDATE campaigns SET status = CASE NEW.stage WHEN 'In progress' THEN 'Active' WHEN 'Blocked' THEN 'Paused' WHEN 'Completed' THEN 'Completed'
    WHEN 'Cancelled' THEN 'Cancelled' WHEN 'Archived' THEN (CASE WHEN OLD.status = 'Completed' THEN 'Completed' ELSE 'Cancelled' END) ELSE 'Planned' END WHERE id = NEW.id;
END;

-- A campaign can serve several brands; one is primary. Shared costs use explicit percentages (empty = not allocated).
CREATE TABLE mc_campaign_brands (
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  brand_id TEXT NOT NULL REFERENCES mc_brands(id),
  is_primary INTEGER NOT NULL DEFAULT 0,
  allocation_pct REAL,
  PRIMARY KEY (campaign_id, brand_id)
);
CREATE INDEX mc_campaign_brands_brand ON mc_campaign_brands(brand_id);
-- Campaigns recorded before the Command Centre: link the brand by its older name.
INSERT INTO mc_campaign_brands (campaign_id, brand_id, is_primary)
  SELECT ca.id, b.id, 1 FROM campaigns ca JOIN mc_brands b ON b.legacy_brand = ca.brand AND b.parent_id IS NULL;
-- New campaigns made from older pages get the same link.
CREATE TRIGGER campaigns_legacy_brand AFTER INSERT ON campaigns
  WHEN NOT EXISTS (SELECT 1 FROM mc_campaign_brands WHERE campaign_id = NEW.id) BEGIN
  INSERT INTO mc_campaign_brands (campaign_id, brand_id, is_primary) SELECT NEW.id, b.id, 1 FROM mc_brands b WHERE b.legacy_brand = NEW.brand AND b.parent_id IS NULL;
END;

/* ---------------- Templates: the tasks an approved campaign (or a content item) starts with ---------------- */
CREATE TABLE mc_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'campaign' CHECK (kind IN ('campaign', 'content')),
  description TEXT NOT NULL DEFAULT '',
  items TEXT NOT NULL DEFAULT '[]',     -- JSON: [{ key, title, offsetDays, effortHours, required, dependsOn: [key], criteria }]
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);

/* ---------------- Tasks ---------------- */
CREATE TABLE mc_tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  campaign_id TEXT REFERENCES campaigns(id),
  deliverable_id TEXT,                   -- set when the task belongs to one channel deliverable
  brand_id TEXT REFERENCES mc_brands(id),
  assignee_id TEXT REFERENCES members(id),
  reviewer_id TEXT REFERENCES members(id),
  priority TEXT NOT NULL DEFAULT 'Normal' CHECK (priority IN ('Low', 'Normal', 'High', 'Critical')),
  due_date TEXT NOT NULL DEFAULT '',
  effort_hours REAL,
  state TEXT NOT NULL DEFAULT 'Backlog' CHECK (state IN ('Backlog', 'Ready', 'In progress', 'Blocked', 'Review', 'Changes requested', 'Done', 'Cancelled')),
  required INTEGER NOT NULL DEFAULT 1,   -- counts toward the parent's progress and closure
  criteria TEXT NOT NULL DEFAULT '',     -- completion criteria
  evidence TEXT NOT NULL DEFAULT '',     -- link or note proving it is done
  evidence_waived_by TEXT REFERENCES members(id),
  blocked_reason TEXT NOT NULL DEFAULT '',
  blocker_owner_id TEXT REFERENCES members(id),
  blocked_review_date TEXT NOT NULL DEFAULT '',
  override_reason TEXT NOT NULL DEFAULT '', -- why it was made ready before its dependencies were done
  cancel_reason TEXT NOT NULL DEFAULT '',
  recurrence_id TEXT,                    -- the same for every occurrence of a recurring task
  recurrence TEXT NOT NULL DEFAULT '' CHECK (recurrence IN ('', 'Weekly', 'Every 2 weeks', 'Monthly')),
  template_key TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  completed_at TEXT,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX mc_tasks_assignee ON mc_tasks(assignee_id, state, due_date);
CREATE INDEX mc_tasks_campaign ON mc_tasks(campaign_id);
CREATE INDEX mc_tasks_deliverable ON mc_tasks(deliverable_id);
CREATE INDEX mc_tasks_recurrence ON mc_tasks(recurrence_id);

CREATE TABLE mc_task_deps (
  task_id TEXT NOT NULL REFERENCES mc_tasks(id),
  depends_on_id TEXT NOT NULL REFERENCES mc_tasks(id),
  PRIMARY KEY (task_id, depends_on_id),
  CHECK (task_id <> depends_on_id)
);
CREATE INDEX mc_task_deps_on ON mc_task_deps(depends_on_id);

/* ---------------- Content: one brief, many channel-specific deliverables ---------------- */
CREATE TABLE mc_content (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  campaign_id TEXT REFERENCES campaigns(id),
  brand_id TEXT NOT NULL REFERENCES mc_brands(id),
  audience TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT '',
  core_message TEXT NOT NULL DEFAULT '',
  cta TEXT NOT NULL DEFAULT '',
  sources TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL DEFAULT '',
  proposed_date TEXT NOT NULL DEFAULT '',
  owner_id TEXT REFERENCES members(id),
  writer_id TEXT REFERENCES members(id),
  designer_id TEXT REFERENCES members(id),
  sensitive TEXT NOT NULL DEFAULT '[]',   -- JSON: legal claims, new jurisdiction, sensitive personal material, fundraising claims, new spend
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Complete', 'Cancelled')),
  cancel_reason TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX mc_content_campaign ON mc_content(campaign_id);

CREATE TABLE mc_deliverables (
  id TEXT PRIMARY KEY,
  content_id TEXT NOT NULL REFERENCES mc_content(id),
  channel_id TEXT NOT NULL REFERENCES mc_channels(id),
  brand_id TEXT NOT NULL REFERENCES mc_brands(id),   -- the brand or market it is published for
  owner_id TEXT REFERENCES members(id),
  stage TEXT NOT NULL DEFAULT 'Brief',
  version INTEGER NOT NULL DEFAULT 0,               -- current copy and creative version (0 = nothing drafted yet)
  required INTEGER NOT NULL DEFAULT 1,
  due_date TEXT NOT NULL DEFAULT '',
  scheduled_at TEXT NOT NULL DEFAULT '',            -- local date and time, in timezone
  timezone TEXT NOT NULL DEFAULT 'America/Toronto',
  utm_campaign TEXT NOT NULL DEFAULT '',
  utm_content TEXT NOT NULL DEFAULT '',
  external_id TEXT NOT NULL DEFAULT '',             -- SocialPilot post ID or scheduling evidence link
  published_url TEXT NOT NULL DEFAULT '',
  published_at TEXT,
  verified_at TEXT,
  verified_by TEXT REFERENCES members(id),
  results TEXT NOT NULL DEFAULT '',                 -- performance review, with source and date
  failure_reason TEXT NOT NULL DEFAULT '',
  cancel_reason TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX mc_deliverables_content ON mc_deliverables(content_id);
CREATE INDEX mc_deliverables_schedule ON mc_deliverables(scheduled_at);

-- Every draft of a deliverable's copy and creative is kept; approvals bind to one version.
CREATE TABLE mc_versions (
  id TEXT PRIMARY KEY,
  deliverable_id TEXT NOT NULL REFERENCES mc_deliverables(id),
  version INTEGER NOT NULL,
  copy TEXT NOT NULL DEFAULT '',
  asset_link TEXT NOT NULL DEFAULT '',
  alt_text TEXT NOT NULL DEFAULT '',                -- accessibility text or captions
  link_url TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  UNIQUE (deliverable_id, version)
);

/* ---------------- Approvals ---------------- */
CREATE TABLE mc_approvals (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('campaign', 'deliverable')),
  target_id TEXT NOT NULL,
  version INTEGER,                                  -- deliverables: the exact version decided on
  kind TEXT NOT NULL CHECK (kind IN ('Campaign approval', 'Internal review', 'Compliance review', 'Final approval')),
  reviewer_id TEXT REFERENCES members(id),          -- who it is waiting for (empty = anyone allowed to decide)
  delegated_by TEXT REFERENCES members(id),         -- the executive who delegated this decision to the reviewer
  requested_by TEXT REFERENCES members(id),
  requested_at TEXT NOT NULL,
  due_date TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT 'Pending' CHECK (decision IN ('Pending', 'Approved', 'Changes requested', 'Rejected', 'Superseded', 'Withdrawn')),
  decided_by TEXT REFERENCES members(id),
  decided_at TEXT,
  comment TEXT NOT NULL DEFAULT ''
);
CREATE INDEX mc_approvals_target ON mc_approvals(target_type, target_id, decision);
CREATE INDEX mc_approvals_pending ON mc_approvals(decision, reviewer_id);

/* ---------------- Notices: assignments, returns and releases, shown in the Attention Centre ---------------- */
CREATE TABLE mc_notices (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  dedupe TEXT NOT NULL,                             -- one notice per event and person
  created_at TEXT NOT NULL,
  read_at TEXT,
  UNIQUE (member_id, dedupe)
);
CREATE INDEX mc_notices_member ON mc_notices(member_id, read_at);

/* ---------------- Settings (approval delegation; nothing is delegated until the executive turns it on) ---------------- */
CREATE TABLE mc_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL
);

-- Starting templates: generic steps from the specification's workflows, to be edited to match how the team works.
INSERT INTO mc_templates (id, name, kind, description, items, created_at, updated_at) VALUES
 ('tpl-social', 'Social campaign', 'campaign', 'Brief to results review for a social campaign. Edit to match how the team works.',
  '[{"key":"brief","title":"Write the content brief","offsetDays":0,"effortHours":2,"required":true,"dependsOn":[],"criteria":"Brief approved by the campaign owner"},
    {"key":"copy","title":"Draft copy for each channel","offsetDays":5,"effortHours":4,"required":true,"dependsOn":["brief"],"criteria":"Copy entered on each deliverable"},
    {"key":"design","title":"Produce creative (design or video)","offsetDays":8,"effortHours":6,"required":true,"dependsOn":["brief"],"criteria":"Creative linked on each deliverable"},
    {"key":"review","title":"Internal review and approval","offsetDays":11,"effortHours":1,"required":true,"dependsOn":["copy","design"],"criteria":"Final approval recorded on each deliverable"},
    {"key":"schedule","title":"Schedule in SocialPilot","offsetDays":13,"effortHours":1,"required":true,"dependsOn":["review"],"criteria":"Post ID or link recorded"},
    {"key":"verify","title":"Verify the published posts","offsetDays":15,"effortHours":1,"required":true,"dependsOn":["schedule"],"criteria":"Public links and verification recorded"},
    {"key":"results","title":"Review results at 7 and 30 days","offsetDays":45,"effortHours":2,"required":true,"dependsOn":["verify"],"criteria":"Results recorded with source and date"}]',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 ('tpl-email', 'Email campaign', 'campaign', 'Audience to send for an email campaign. Edit to match how the team works.',
  '[{"key":"audience","title":"Choose the audience and check suppressions","offsetDays":0,"effortHours":2,"required":true,"dependsOn":[],"criteria":"Segment chosen; suppressed contacts excluded"},
    {"key":"draft","title":"Draft subject, body and call to action","offsetDays":4,"effortHours":3,"required":true,"dependsOn":["audience"],"criteria":"Draft entered"},
    {"key":"test","title":"Test rendering, links and unsubscribe","offsetDays":7,"effortHours":1,"required":true,"dependsOn":["draft"],"criteria":"Test send checked"},
    {"key":"approve","title":"Approval","offsetDays":8,"effortHours":1,"required":true,"dependsOn":["test"],"criteria":"Final approval recorded"},
    {"key":"send","title":"Send through the authorized provider","offsetDays":10,"effortHours":1,"required":true,"dependsOn":["approve"],"criteria":"Mailing sent"},
    {"key":"results","title":"Record delivery, bounce, unsubscribe and click results","offsetDays":17,"effortHours":1,"required":true,"dependsOn":["send"],"criteria":"Results recorded with date"}]',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 ('tpl-podcast', 'Podcast episode', 'campaign', 'Topic to derivatives for one episode. Edit to match how the team works.',
  '[{"key":"topic","title":"Topic and guest proposal","offsetDays":0,"effortHours":1,"required":true,"dependsOn":[],"criteria":"Topic approved"},
    {"key":"consent","title":"Guest release or consent","offsetDays":3,"effortHours":1,"required":false,"dependsOn":["topic"],"criteria":"Signed release on file (outside Momentum)"},
    {"key":"outline","title":"Research and outline","offsetDays":5,"effortHours":3,"required":true,"dependsOn":["topic"],"criteria":"Outline linked"},
    {"key":"record","title":"Record","offsetDays":10,"effortHours":2,"required":true,"dependsOn":["outline"],"criteria":"Master recording linked"},
    {"key":"edit","title":"Edit, captions and transcript","offsetDays":14,"effortHours":6,"required":true,"dependsOn":["record"],"criteria":"Edited master and transcript linked"},
    {"key":"thumb","title":"Thumbnail and description","offsetDays":15,"effortHours":2,"required":true,"dependsOn":["edit"],"criteria":"Linked"},
    {"key":"approve","title":"Review and approval","offsetDays":16,"effortHours":1,"required":true,"dependsOn":["thumb"],"criteria":"Final approval recorded"},
    {"key":"publish","title":"Upload and verify publicly","offsetDays":18,"effortHours":1,"required":true,"dependsOn":["approve"],"criteria":"Public links recorded"},
    {"key":"clips","title":"Clips, newsletter and article derivatives","offsetDays":21,"effortHours":4,"required":true,"dependsOn":["publish"],"criteria":"Each derivative scheduled or cancelled with a reason"}]',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 ('tpl-web', 'Website page', 'campaign', 'Request to verified page for a website change. Edit to match how the team works.',
  '[{"key":"request","title":"Request: page, objective, keyword and jurisdiction","offsetDays":0,"effortHours":1,"required":true,"dependsOn":[],"criteria":"Request recorded"},
    {"key":"baseline","title":"Capture baseline and back up the page","offsetDays":2,"effortHours":1,"required":true,"dependsOn":["request"],"criteria":"Backup and baseline linked"},
    {"key":"draft","title":"Draft copy and design","offsetDays":7,"effortHours":6,"required":true,"dependsOn":["baseline"],"criteria":"Draft linked"},
    {"key":"legal","title":"Review legal claims and SEO metadata","offsetDays":9,"effortHours":2,"required":true,"dependsOn":["draft"],"criteria":"Review recorded"},
    {"key":"test","title":"Stage and test desktop, mobile, links, forms and analytics","offsetDays":11,"effortHours":3,"required":true,"dependsOn":["legal"],"criteria":"Test notes linked"},
    {"key":"approve","title":"Approval","offsetDays":12,"effortHours":1,"required":true,"dependsOn":["test"],"criteria":"Final approval recorded"},
    {"key":"publish","title":"Publish and verify the public page","offsetDays":13,"effortHours":1,"required":true,"dependsOn":["approve"],"criteria":"Screenshot and verification time recorded"}]',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
