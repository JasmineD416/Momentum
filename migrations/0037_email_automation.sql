-- Email Phase 3: automations, replies, website enquiries into email lists.

-- When a tag was put on a contact (NULL for tags added before this change). Starts "tag added" automations.
ALTER TABLE email_subscriber_tags ADD COLUMN added_at TEXT;

CREATE TABLE email_automations (
  id TEXT PRIMARY KEY,
  brand TEXT NOT NULL REFERENCES email_brands(id),
  name TEXT NOT NULL,
  trigger TEXT NOT NULL,                            -- JSON {type:'subscribed'|'tag_added'|'form_submitted'|'clicked'|'date_field', …}
  steps TEXT NOT NULL,                              -- JSON list of steps (wait, send, branch, tag, task)
  relevance TEXT NOT NULL DEFAULT '[]',             -- like a mailing's: organization types / industries for published or disclosed consent
  status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Active', 'Paused', 'Archived')),
  content_rev INTEGER NOT NULL DEFAULT 1,           -- goes up with every change to the trigger or steps
  approval_status TEXT NOT NULL DEFAULT 'Not submitted' CHECK (approval_status IN ('Not submitted', 'In review', 'Changes requested', 'Approved')),
  approved_rev INTEGER,
  activated_at TEXT,                                -- people qualify only from this moment on
  pause_reason TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  edited_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX email_automations_status ON email_automations(status);

-- Each approved version is kept, so people part-way through keep the steps they started with.
CREATE TABLE email_automation_versions (
  automation_id TEXT NOT NULL REFERENCES email_automations(id),
  rev INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  steps TEXT NOT NULL,                              -- with each send step's template version fixed
  approved_at TEXT NOT NULL,
  PRIMARY KEY (automation_id, rev)
);

CREATE TABLE email_automation_approvals (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('submitted', 'approved', 'changes_requested', 'withdrawn')),
  actor_id TEXT NOT NULL REFERENCES members(id),
  role TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL
);
CREATE INDEX email_automation_approvals_a ON email_automation_approvals(automation_id, at);
CREATE TRIGGER email_automation_approvals_no_update BEFORE UPDATE ON email_automation_approvals BEGIN SELECT RAISE(ABORT, 'Approval records can''t be changed.'); END;
CREATE TRIGGER email_automation_approvals_no_delete BEFORE DELETE ON email_automation_approvals BEGIN SELECT RAISE(ABORT, 'Approval records can''t be deleted.'); END;

-- Each send step of each approved version sends through its own mailing, so delivery, clicks, unsubscribes,
-- the frequency cap and reports all work as they do for mailings.
ALTER TABLE mailings ADD COLUMN automation_id TEXT REFERENCES email_automations(id);
-- A person gets each email at most once per year (date automations repeat yearly, so each year has its own mailing).
CREATE TABLE email_automation_mailings (
  automation_id TEXT NOT NULL REFERENCES email_automations(id),
  rev INTEGER NOT NULL,
  step INTEGER NOT NULL,
  cycle TEXT NOT NULL DEFAULT '',                   -- '' or the year of a date automation's date
  mailing_id TEXT NOT NULL REFERENCES mailings(id),
  PRIMARY KEY (automation_id, rev, step, cycle)
);

CREATE TABLE email_automation_runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL REFERENCES email_automations(id),
  rev INTEGER NOT NULL,                             -- the approved version this person follows
  subscriber_id TEXT NOT NULL REFERENCES subscribers(id),
  cycle TEXT NOT NULL DEFAULT '',                   -- date automations: the date that started it, so it can run again next year
  step INTEGER NOT NULL DEFAULT 0,
  next_at TEXT,
  recipient_id TEXT,                                -- the message of the current send step
  tries INTEGER NOT NULL DEFAULT 0,                 -- days waited for the frequency cap at the current send step
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Completed', 'Left', 'Stopped')),
  outcome TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE (automation_id, subscriber_id, cycle)
);
CREATE INDEX email_automation_runs_due ON email_automation_runs(status, next_at);
CREATE INDEX email_automation_runs_sub ON email_automation_runs(subscriber_id);

-- Replies to marketing email, forwarded in from each brand's reply-to mailbox.
CREATE TABLE email_inbound_links (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1,
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  revoked_by TEXT REFERENCES members(id),
  revoked_at TEXT
);
CREATE TABLE email_replies (
  id TEXT PRIMARY KEY,
  brand TEXT NOT NULL REFERENCES email_brands(id),
  subscriber_id TEXT REFERENCES subscribers(id),
  mailing_id TEXT REFERENCES mailings(id),
  from_email TEXT NOT NULL,
  from_name TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',                    -- plain text, at most 20,000 characters
  message_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'Reply' CHECK (kind IN ('Reply', 'Unsubscribe request', 'Out of office')),
  status TEXT NOT NULL DEFAULT 'New' CHECK (status IN ('New', 'Handled')),
  source TEXT NOT NULL DEFAULT 'forwarded',         -- forwarded | logged by staff
  handled_by TEXT REFERENCES members(id),
  handled_at TEXT,
  pnc_id TEXT,                                      -- set only by an explicit "Create PNC"
  mk_contact_id TEXT REFERENCES mk_contacts(id),
  created_by TEXT REFERENCES members(id),
  received_at TEXT NOT NULL
);
CREATE INDEX email_replies_brand ON email_replies(brand, status, received_at);
CREATE UNIQUE INDEX email_replies_message ON email_replies(brand, message_id) WHERE message_id <> '';

-- Website enquiry links can also add the enquirer to a brand's email list.
ALTER TABLE intake_links ADD COLUMN email_brand TEXT NOT NULL DEFAULT '';
ALTER TABLE intake_links ADD COLUMN email_mode TEXT NOT NULL DEFAULT 'off' CHECK (email_mode IN ('off', 'checkbox', 'inquiry'));
ALTER TABLE intake_links ADD COLUMN email_wording TEXT NOT NULL DEFAULT '';
