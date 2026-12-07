-- Marketing Command Centre, Phase 4: objectives and results, analytics imports, SocialPilot reconciliation, integration incidents
-- and scheduled automations. No API tokens are stored: SocialPilot is reconciled from its exports until API access is confirmed.

-- Objectives per brand and campaign (spec section 18). A target counts only once the executive approves it.
CREATE TABLE mc_objectives (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('brand', 'campaign')),
  entity_id TEXT NOT NULL,
  metric TEXT NOT NULL,                             -- e.g. "Qualified inquiries"
  definition TEXT NOT NULL DEFAULT '',              -- what counts, and the denominator for rates
  unit TEXT NOT NULL DEFAULT '',                    -- e.g. "inquiries", "%", "CAD"
  baseline REAL,                                    -- NULL = not measured yet (never zero)
  baseline_date TEXT NOT NULL DEFAULT '',
  target REAL,
  rollup TEXT NOT NULL DEFAULT 'Latest' CHECK (rollup IN ('Latest', 'Sum')), -- Latest: the most recent figure in the period (followers); Sum: added up (inquiries per month)
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  owner_id TEXT REFERENCES members(id),
  source TEXT NOT NULL DEFAULT '',                  -- where results come from (SocialPilot export, Google Analytics, KDP report...)
  status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Proposed', 'Approved', 'Returned', 'Retired')),
  submitted_by TEXT REFERENCES members(id),
  submitted_at TEXT,
  decided_by TEXT REFERENCES members(id),
  decided_at TEXT,
  decision_comment TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX mc_objectives_entity ON mc_objectives(entity_type, entity_id, status);

-- Recorded results. One value per thing, measure, period and source, so importing the same export twice changes nothing.
CREATE TABLE mc_metrics (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('brand', 'campaign', 'channel', 'deliverable')),
  entity_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  source TEXT NOT NULL,
  observed_at TEXT NOT NULL,                        -- when the figure was read from the source
  note TEXT NOT NULL DEFAULT '',
  import_id TEXT,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  UNIQUE (entity_type, entity_id, metric, period_start, period_end, source)
);
CREATE INDEX mc_metrics_entity ON mc_metrics(entity_type, entity_id, metric, period_end);
CREATE INDEX mc_metrics_import ON mc_metrics(import_id);

-- Imports now also carry analytics and SocialPilot files; the column mapping used is kept with each one.
ALTER TABLE mc_imports ADD COLUMN mapping TEXT NOT NULL DEFAULT '{}';
ALTER TABLE mc_imports ADD COLUMN conflict_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mc_imports ADD COLUMN undo_data TEXT NOT NULL DEFAULT '[]';     -- SocialPilot imports: the blank fields they filled, so undo can clear them

-- Where an import disagrees with Momentum. Nothing is overwritten until someone chooses which value is right.
CREATE TABLE mc_sync_conflicts (
  id TEXT PRIMARY KEY,
  import_id TEXT,
  source TEXT NOT NULL,                             -- 'SocialPilot' or an analytics source
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  field TEXT NOT NULL,
  momentum_value TEXT NOT NULL DEFAULT '',
  external_value TEXT NOT NULL DEFAULT '',
  external_ref TEXT NOT NULL DEFAULT '',            -- external post ID or file line
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Used external', 'Kept Momentum')),
  resolved_by TEXT REFERENCES members(id),
  resolved_at TEXT,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX mc_sync_conflicts_open ON mc_sync_conflicts(status, entity_type, entity_id);

-- One actionable incident per failure (a failed post, an automation that errored), however often it repeats.
CREATE TABLE mc_incidents (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  dedupe TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  retry_count INTEGER NOT NULL DEFAULT 0,
  owner_id TEXT REFERENCES members(id),
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Resolved')),
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  resolved_by TEXT REFERENCES members(id),
  resolved_at TEXT,
  resolution TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX mc_incidents_open ON mc_incidents(dedupe) WHERE status = 'Open';

-- Scheduled automations. All start switched off; the executive or an administrator turns each on.
CREATE TABLE mc_automations (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  config TEXT NOT NULL DEFAULT '{}',
  last_run_at TEXT,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL
);
CREATE TABLE mc_automation_runs (
  id TEXT PRIMARY KEY,
  automation_key TEXT NOT NULL REFERENCES mc_automations(key),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('Done', 'Nothing to do', 'Failed')),
  created_count INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '',
  run_by TEXT REFERENCES members(id)                -- NULL = the scheduler
);
CREATE INDEX mc_automation_runs_key ON mc_automation_runs(automation_key, started_at);

INSERT INTO mc_automations (key, name, description, config, updated_at) VALUES
 ('weekly-review', 'Weekly planning review', 'Every Monday, a planning review task for each marketing manager: review each brand, set next week’s deliverables and capacity, check upcoming launches.', '{"weekday":1}', '2026-12-07T00:00:00Z'),
 ('monthly-report', 'Monthly report', 'On the first working day of each month, a draft report for the month just ended (figures worked out from the records) and a task for the managers to write it up.', '{}', '2026-12-07T00:00:00Z'),
 ('metric-capture', 'Results capture', 'Seven and thirty days after a post is verified, a task for its owner to record its results with the source and date.', '{"days":[7,30]}', '2026-12-07T00:00:00Z');

-- Speeds up the dashboard and calendar.
CREATE INDEX IF NOT EXISTS mc_deliverables_external ON mc_deliverables(external_id) WHERE external_id <> '';
CREATE INDEX IF NOT EXISTS mc_tasks_template ON mc_tasks(template_key) WHERE template_key <> '';
