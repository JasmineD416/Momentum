-- Email campaigns, Phase 1 (EMAIL-CAMPAIGNS-SPEC.md): brands as data, structured consent evidence, directories,
-- tags, segments, block templates, mailing approvals and delivery events.

-- Brands that send email. Access: Marketing plus the brand's division.
CREATE TABLE email_brands (
  id TEXT PRIMARY KEY,
  mc_brand_id TEXT REFERENCES mc_brands(id),
  name TEXT NOT NULL,
  division TEXT NOT NULL,
  campaign_brand TEXT NOT NULL DEFAULT '',          -- name used by campaigns and marketing contacts ('' = none)
  status TEXT NOT NULL DEFAULT 'Setting up' CHECK (status IN ('Setting up', 'Active', 'Paused', 'Retired')),
  legal_name TEXT NOT NULL DEFAULT '',
  frequency_days INTEGER NOT NULL DEFAULT 3,        -- at most one marketing email per person in this many days
  licensee_ids TEXT NOT NULL DEFAULT '[]',          -- JSON: members who give the lawyer (licensee) approval
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
INSERT INTO email_brands (id, mc_brand_id, name, division, campaign_brand, status, legal_name, sort, created_at, updated_at)
SELECT b.id, (SELECT id FROM mc_brands WHERE id = b.mc), b.name, b.division, b.campaign, CASE WHEN EXISTS (SELECT 1 FROM email_senders s WHERE s.brand = b.id) THEN 'Active' ELSE 'Setting up' END,
  b.legal, b.sort, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM (
  SELECT 'jdco' AS id, 'b-jdlaw' AS mc, 'JD&Co Law Firm' AS name, 'jdco' AS division, 'JD&Co Law Firm' AS campaign, 'Jasmine Daya & Co.' AS legal, 1 AS sort
  UNION ALL SELECT 'lawgirl', 'b-lawgirl', 'Law Girl', 'lawgirl', 'Law Girl', '', 2
  UNION ALL SELECT 'plstack', 'b-pls', 'The Private Lenders Stack', 'plstack', 'The Private Lenders Stack', '', 3
  UNION ALL SELECT 'cbpla', 'b-cbpla', 'CBPLA', 'cbpla', 'CBPLA', 'Cross-Border Private Lenders Association', 4
  UNION ALL SELECT 'publishing', 'b-jdpub', 'JD Publishing', 'publishing', 'JD Publishing', 'JD Publishing Inc.', 5
  UNION ALL SELECT 'kitchen', 'b-kitchen', 'JD in the Kitchen', 'kitchen', 'JD in the Kitchen', '', 6
  UNION ALL SELECT 'mitigate', 'b-pls-mitigate', 'Mitigate Insurance Risk', 'plstack', '', '', 7
  UNION ALL SELECT 'regulate', 'b-pls-regulate', 'Regulate Licensing', 'plstack', '', '', 8
  UNION ALL SELECT 'solterra', 'b-hold-solterra', 'Solterra Foundation', 'properties', '', '', 9
  UNION ALL SELECT 'holdings', 'b-holdings', 'JD Holdings Corp.', 'properties', '', 'JD Holdings Corp.', 10
) b;

ALTER TABLE email_senders ADD COLUMN sending_domain TEXT NOT NULL DEFAULT '';
ALTER TABLE email_senders ADD COLUMN mail_from_domain TEXT NOT NULL DEFAULT '';
ALTER TABLE email_senders ADD COLUMN configuration_set TEXT NOT NULL DEFAULT '';
ALTER TABLE email_senders ADD COLUMN contact_line TEXT NOT NULL DEFAULT '';
ALTER TABLE email_senders ADD COLUMN privacy_url TEXT NOT NULL DEFAULT '';
ALTER TABLE email_senders ADD COLUMN click_tracking INTEGER NOT NULL DEFAULT 1;
ALTER TABLE email_senders ADD COLUMN open_tracking INTEGER NOT NULL DEFAULT 0;
ALTER TABLE email_senders ADD COLUMN requires_licensee_approval INTEGER NOT NULL DEFAULT 0;
ALTER TABLE email_senders ADD COLUMN identity_status TEXT NOT NULL DEFAULT '';    -- Verified | Pending | Failed | ''
ALTER TABLE email_senders ADD COLUMN identity_checked_at TEXT;
ALTER TABLE email_senders ADD COLUMN warmup_plan TEXT NOT NULL DEFAULT '';
UPDATE email_senders SET requires_licensee_approval = 1 WHERE brand = 'jdco';

-- Contacts: business details used for segments and for the relevance rule.
ALTER TABLE subscribers ADD COLUMN job_title TEXT NOT NULL DEFAULT '';
ALTER TABLE subscribers ADD COLUMN organization_type TEXT NOT NULL DEFAULT '';
ALTER TABLE subscribers ADD COLUMN industry TEXT NOT NULL DEFAULT '';
ALTER TABLE subscribers ADD COLUMN province TEXT NOT NULL DEFAULT '';
ALTER TABLE subscribers ADD COLUMN country TEXT NOT NULL DEFAULT 'CA';
ALTER TABLE subscribers ADD COLUMN city TEXT NOT NULL DEFAULT '';
ALTER TABLE subscribers ADD COLUMN website TEXT NOT NULL DEFAULT '';
ALTER TABLE subscribers ADD COLUMN email_status TEXT NOT NULL DEFAULT 'Unchecked' CHECK (email_status IN ('Unchecked', 'Valid', 'Risky', 'Invalid'));
ALTER TABLE subscribers ADD COLUMN email_check_note TEXT NOT NULL DEFAULT '';
ALTER TABLE subscribers ADD COLUMN email_checked_at TEXT;
ALTER TABLE subscribers ADD COLUMN custom TEXT NOT NULL DEFAULT '{}';

-- Import settings beyond the consent basis: directory, tag, shared source link, relevance note.
ALTER TABLE subscriber_imports ADD COLUMN options TEXT NOT NULL DEFAULT '{}';

-- Directories say where contacts came from. They are never consent.
CREATE TABLE email_directories (
  id TEXT PRIMARY KEY,
  brand TEXT NOT NULL REFERENCES email_brands(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_summary TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  archived_at TEXT,
  rev INTEGER NOT NULL DEFAULT 1,
  UNIQUE (brand, name)
);
CREATE TABLE email_directory_members (
  directory_id TEXT NOT NULL REFERENCES email_directories(id),
  subscriber_id TEXT NOT NULL REFERENCES subscribers(id),
  added_at TEXT NOT NULL,
  import_id TEXT,
  PRIMARY KEY (directory_id, subscriber_id)
);
CREATE INDEX email_directory_members_sub ON email_directory_members(subscriber_id);

CREATE TABLE email_tags (
  id TEXT PRIMARY KEY,
  brand TEXT NOT NULL REFERENCES email_brands(id),
  name TEXT NOT NULL COLLATE NOCASE,
  created_at TEXT NOT NULL,
  UNIQUE (brand, name)
);
CREATE TABLE email_subscriber_tags (
  tag_id TEXT NOT NULL REFERENCES email_tags(id),
  subscriber_id TEXT NOT NULL REFERENCES subscribers(id),
  PRIMARY KEY (tag_id, subscriber_id)
);
CREATE INDEX email_subscriber_tags_sub ON email_subscriber_tags(subscriber_id);

-- Consent: the basis and its review state live on the subscription; the evidence is append-only.
ALTER TABLE subscriptions ADD COLUMN consent_basis TEXT NOT NULL DEFAULT '';
ALTER TABLE subscriptions ADD COLUMN consent_review TEXT NOT NULL DEFAULT 'Not needed' CHECK (consent_review IN ('Not needed', 'Needs review', 'Approved', 'Rejected'));
ALTER TABLE subscriptions ADD COLUMN reviewed_by TEXT REFERENCES members(id);
ALTER TABLE subscriptions ADD COLUMN reviewed_at TEXT;
ALTER TABLE subscriptions ADD COLUMN latest_evidence_id TEXT;

UPDATE subscriptions SET consent_basis = CASE
  WHEN consent_type = 'Express' THEN 'express_written'
  WHEN (SELECT consent_basis FROM subscriber_imports i WHERE i.id = subscriptions.import_id) = 'inquiry' THEN 'implied_ebr_inquiry'
  ELSE 'implied_ebr_purchase' END;

-- No foreign keys to subscribers or mailings: these records outlive a deleted contact or mailing.
CREATE TABLE consent_evidence (
  id TEXT PRIMARY KEY,
  subscriber_id TEXT NOT NULL,
  brand TEXT NOT NULL,
  basis TEXT NOT NULL,
  obtained_at TEXT NOT NULL,
  obtained_by TEXT,
  method TEXT NOT NULL,                             -- manual | import | marketing_contact | preference_centre | migrated
  source_url TEXT NOT NULL DEFAULT '',
  snapshot_file_id TEXT,
  request_wording TEXT NOT NULL DEFAULT '',
  wording_version TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  relevance_note TEXT NOT NULL DEFAULT '',
  no_solicitation_checked INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  import_id TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX consent_evidence_sub ON consent_evidence(subscriber_id, brand, created_at);
CREATE TRIGGER consent_evidence_no_update BEFORE UPDATE ON consent_evidence BEGIN SELECT RAISE(ABORT, 'Consent evidence can''t be changed.'); END;
CREATE TRIGGER consent_evidence_no_delete BEFORE DELETE ON consent_evidence BEGIN SELECT RAISE(ABORT, 'Consent evidence can''t be deleted.'); END;

INSERT INTO consent_evidence (id, subscriber_id, brand, basis, obtained_at, method, notes, expires_at, import_id, created_at)
SELECT lower(hex(randomblob(16))), subscriber_id, brand, consent_basis, consent_date, 'migrated', consent_source, NULLIF(implied_until, ''), import_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM subscriptions;
UPDATE subscriptions SET latest_evidence_id = (SELECT e.id FROM consent_evidence e WHERE e.subscriber_id = subscriptions.subscriber_id AND e.brand = subscriptions.brand LIMIT 1);

CREATE TABLE consent_log (
  id TEXT PRIMARY KEY,
  subscriber_id TEXT NOT NULL,
  brand TEXT NOT NULL,
  change TEXT NOT NULL,                             -- subscribed | unsubscribed | resubscribed | basis_changed | reviewed | suppressed | details_updated
  from_value TEXT NOT NULL DEFAULT '',
  to_value TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,                             -- link | one_click | preference_centre | staff | import | ses | system
  actor_id TEXT,
  mailing_id TEXT,
  at TEXT NOT NULL
);
CREATE INDEX consent_log_sub ON consent_log(subscriber_id, brand, at);
CREATE TRIGGER consent_log_no_update BEFORE UPDATE ON consent_log BEGIN SELECT RAISE(ABORT, 'The consent log can''t be changed.'); END;
CREATE TRIGGER consent_log_no_delete BEFORE DELETE ON consent_log BEGIN SELECT RAISE(ABORT, 'The consent log can''t be deleted.'); END;

-- Suppression: brand '' blocks every brand (bounces, complaints, manual); otherwise only that brand.
CREATE TABLE suppressions_new (
  email TEXT NOT NULL COLLATE NOCASE,
  brand TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL CHECK (reason IN ('Hard bounce', 'Complaint', 'Manual')),
  detail TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (email, brand)
);
INSERT INTO suppressions_new (email, brand, reason, detail, created_by, created_at) SELECT email, '', reason, detail, created_by, created_at FROM suppressions;
DROP TABLE suppressions;
ALTER TABLE suppressions_new RENAME TO suppressions;

CREATE TABLE email_segments (
  id TEXT PRIMARY KEY,
  brand TEXT NOT NULL REFERENCES email_brands(id),
  name TEXT NOT NULL,
  rules TEXT NOT NULL,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE email_templates (
  id TEXT PRIMARY KEY,
  brand TEXT REFERENCES email_brands(id),           -- NULL = shared by every brand
  name TEXT NOT NULL,
  blocks TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Approved', 'Archived')),
  approved_by TEXT REFERENCES members(id),
  approved_at TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE email_template_versions (
  template_id TEXT NOT NULL REFERENCES email_templates(id),
  version INTEGER NOT NULL,
  blocks TEXT NOT NULL,
  saved_by TEXT REFERENCES members(id),
  saved_at TEXT NOT NULL,
  PRIMARY KEY (template_id, version)
);

ALTER TABLE mailings ADD COLUMN template_id TEXT REFERENCES email_templates(id);
ALTER TABLE mailings ADD COLUMN blocks TEXT;                       -- JSON block list; NULL = Markdown/HTML body
ALTER TABLE mailings ADD COLUMN audience TEXT NOT NULL DEFAULT '{"all":true}';
ALTER TABLE mailings ADD COLUMN relevance TEXT NOT NULL DEFAULT '[]'; -- JSON: organization types / industries this message is relevant to
ALTER TABLE mailings ADD COLUMN purpose TEXT NOT NULL DEFAULT 'marketing';
ALTER TABLE mailings ADD COLUMN content_rev INTEGER NOT NULL DEFAULT 1;
ALTER TABLE mailings ADD COLUMN edited_by TEXT REFERENCES members(id);
ALTER TABLE mailings ADD COLUMN approval_status TEXT NOT NULL DEFAULT 'Not submitted';
ALTER TABLE mailings ADD COLUMN approved_rev INTEGER;
ALTER TABLE mailings ADD COLUMN eligible_count INTEGER;
ALTER TABLE mailings ADD COLUMN blocked_count INTEGER;
ALTER TABLE mailings ADD COLUMN delivered_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mailings ADD COLUMN click_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mailings ADD COLUMN open_count INTEGER NOT NULL DEFAULT 0;
UPDATE mailings SET edited_by = created_by;
-- Mailings already sent or under way were sent before approvals existed.
UPDATE mailings SET approval_status = 'Approved', approved_rev = content_rev WHERE status <> 'Draft';

ALTER TABLE mailing_recipients ADD COLUMN basis TEXT NOT NULL DEFAULT '';
ALTER TABLE mailing_recipients ADD COLUMN evidence_id TEXT;
ALTER TABLE mailing_recipients ADD COLUMN skip_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE mailing_recipients ADD COLUMN delivered_at TEXT;
ALTER TABLE mailing_recipients ADD COLUMN first_click_at TEXT;
ALTER TABLE mailing_recipients ADD COLUMN first_open_at TEXT;
CREATE INDEX mailing_recipients_sub ON mailing_recipients(subscriber_id, sent_at);

CREATE TABLE mailing_approvals (
  id TEXT PRIMARY KEY,
  mailing_id TEXT NOT NULL,
  rev INTEGER NOT NULL,                             -- the mailing's content revision
  action TEXT NOT NULL CHECK (action IN ('submitted', 'approved', 'changes_requested', 'withdrawn')),
  actor_id TEXT NOT NULL REFERENCES members(id),
  role TEXT NOT NULL DEFAULT '',                    -- reviewer | licensee | reviewer+licensee
  comment TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL
);
CREATE INDEX mailing_approvals_mailing ON mailing_approvals(mailing_id, at);
CREATE TRIGGER mailing_approvals_no_update BEFORE UPDATE ON mailing_approvals BEGIN SELECT RAISE(ABORT, 'Approval records can''t be changed.'); END;
CREATE TRIGGER mailing_approvals_no_delete BEFORE DELETE ON mailing_approvals BEGIN SELECT RAISE(ABORT, 'Approval records can''t be deleted.'); END;

CREATE TABLE email_events (
  id TEXT PRIMARY KEY,                              -- SNS MessageId: a repeated delivery is recorded once
  provider_id TEXT NOT NULL DEFAULT '',
  mailing_id TEXT,
  subscriber_id TEXT,
  brand TEXT,
  type TEXT NOT NULL,                               -- send | delivery | bounce | complaint | reject | delay | open | click | rendering_failure
  subtype TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE INDEX email_events_mailing ON email_events(mailing_id, type);
CREATE INDEX email_events_provider ON email_events(provider_id);
CREATE TRIGGER email_events_no_update BEFORE UPDATE ON email_events BEGIN SELECT RAISE(ABORT, 'Delivery events can''t be changed.'); END;
CREATE TRIGGER email_events_no_delete BEFORE DELETE ON email_events BEGIN SELECT RAISE(ABORT, 'Delivery events can''t be deleted.'); END;
