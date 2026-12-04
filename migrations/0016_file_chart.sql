-- JD&Co master file chart: one row per file, grouped as Active, Settled / closed, Transferred, or Verify / intake.
-- Litigation milestones and the date of loss are free text, as in the firm's spreadsheet ("Issued Jan 16, 2025").
-- Money is integer cents; NULL means not recorded. Outstanding is worked out as fees + tax − payments.
CREATE TABLE file_chart (
  id TEXT PRIMARY KEY,
  section TEXT NOT NULL CHECK (section IN ('active', 'closed', 'transferred', 'intake')),
  client_matter TEXT NOT NULL,
  referral TEXT NOT NULL DEFAULT '',
  file_type TEXT NOT NULL DEFAULT '',
  jurisdiction TEXT NOT NULL DEFAULT '',
  file_number TEXT NOT NULL DEFAULT '',
  loss_date TEXT NOT NULL DEFAULT '',
  das TEXT NOT NULL DEFAULT '',
  claim_issued TEXT NOT NULL DEFAULT '',
  defence TEXT NOT NULL DEFAULT '',
  discovery TEXT NOT NULL DEFAULT '',
  mediation TEXT NOT NULL DEFAULT '',
  pretrial TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  next_action TEXT NOT NULL DEFAULT '',
  owner_id TEXT REFERENCES members(id),
  next_deadline TEXT NOT NULL DEFAULT '',
  payer TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'CAD' CHECK (currency IN ('CAD', 'USD')),
  fees_cents INTEGER,
  tax_cents INTEGER,
  payments_cents INTEGER,
  fee_terms TEXT NOT NULL DEFAULT '',
  verification TEXT NOT NULL DEFAULT 'Review' CHECK (verification IN ('Review', 'Verified')),
  box_link TEXT NOT NULL DEFAULT '',
  email_link TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX file_chart_section ON file_chart(section, client_matter COLLATE NOCASE);
CREATE INDEX file_chart_deadline ON file_chart(next_deadline) WHERE next_deadline <> '';
