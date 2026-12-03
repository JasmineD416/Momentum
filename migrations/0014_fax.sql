-- Fax Centre: sending and receiving faxes through a carrier API (Telnyx), with cover sheets, confirmations, retries,
-- Box filing, notifications, reports and a tamper-evident audit trail. Every table carries `org` so a second entity
-- (its own number, branding and staff) can be added later without reshaping the data.

-- Management-editable settings (one row per organization). Carrier keys are server secrets, never stored here.
CREATE TABLE fax_settings (
  org TEXT PRIMARY KEY,
  data TEXT NOT NULL DEFAULT '{}',                 -- JSON, see src/worker/fax/settings.ts
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);

-- Fax numbers and sending identities.
CREATE TABLE fax_numbers (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL DEFAULT 'jdco',
  number TEXT NOT NULL UNIQUE,                     -- E.164, e.g. +14165550100
  label TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'telnyx',
  provider_ref TEXT NOT NULL DEFAULT '',           -- carrier number id, if any
  status TEXT NOT NULL CHECK (status IN ('Active', 'Testing', 'Inactive')) DEFAULT 'Testing',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE fax_contacts (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL DEFAULT 'jdco',
  organization TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT '',
  fax TEXT NOT NULL,                               -- E.164
  alt_fax TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  jurisdiction TEXT NOT NULL DEFAULT '',
  last_verified TEXT NOT NULL DEFAULT '',          -- YYYY-MM-DD
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX fax_contacts_fax ON fax_contacts (org, fax);

-- One row per fax, incoming or outgoing.
CREATE TABLE fax_records (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL DEFAULT 'jdco',
  ref_no INTEGER NOT NULL,                         -- shown as 000124
  direction TEXT NOT NULL CHECK (direction IN ('out', 'in')),
  status TEXT NOT NULL CHECK (status IN ('Draft', 'Queued', 'Sending', 'Delivered', 'Failed', 'Retrying', 'Cancelled', 'Unknown', 'Received')),
  from_number TEXT NOT NULL DEFAULT '',
  to_number TEXT NOT NULL DEFAULT '',
  organization TEXT NOT NULL DEFAULT '',           -- recipient (outgoing) or sender (incoming) organization
  attention TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',                -- cover message
  urgent INTEGER NOT NULL DEFAULT 0,
  cover_sheet INTEGER NOT NULL DEFAULT 1,
  contact_id TEXT REFERENCES fax_contacts(id),
  matter_id TEXT REFERENCES matters(id),
  sender_id TEXT REFERENCES members(id),           -- employee who sent it (outgoing)
  assigned_id TEXT REFERENCES members(id),
  pages INTEGER NOT NULL DEFAULT 0,                -- total pages incl. cover sheet (outgoing) or pages received
  pages_sent INTEGER,                              -- pages the carrier reports as transmitted
  final_doc_id TEXT,                               -- the exact PDF submitted (outgoing) or received (incoming)
  final_hash TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  provider_ref TEXT,                               -- carrier fax id of the latest attempt (outgoing) or the received fax
  failure_reason TEXT NOT NULL DEFAULT '',
  failure_category TEXT NOT NULL DEFAULT '',       -- busy, no_answer, network, invalid_number, partial, unknown, permanent
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  deadline TEXT NOT NULL DEFAULT '',               -- optional: delivery must be confirmed by (outgoing)
  escalated_at TEXT,
  resolved_at TEXT,                                -- a failure someone has dealt with
  resolved_note TEXT NOT NULL DEFAULT '',
  -- Incoming processing, tracked separately: opening a fax is not processing it.
  read_at TEXT,
  assigned_at TEXT,
  processed_at TEXT,
  processed_by TEXT REFERENCES members(id),
  notes TEXT NOT NULL DEFAULT '',
  -- Box filing
  box_status TEXT NOT NULL CHECK (box_status IN ('', 'Pending', 'Filed', 'Failed')) DEFAULT '',
  box_file_id TEXT NOT NULL DEFAULT '',
  box_confirmation_id TEXT NOT NULL DEFAULT '',
  box_link TEXT NOT NULL DEFAULT '',
  box_error TEXT NOT NULL DEFAULT '',
  box_attempts INTEGER NOT NULL DEFAULT 0,
  legal_hold INTEGER NOT NULL DEFAULT 0,
  duplicated_from TEXT REFERENCES fax_records(id),
  submitted_at TEXT,
  completed_at TEXT,
  received_at TEXT,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  UNIQUE (org, ref_no)
);
CREATE UNIQUE INDEX fax_records_inbound_ref ON fax_records (provider, provider_ref) WHERE direction = 'in';
CREATE INDEX fax_records_list ON fax_records (org, direction, status, created_at);
CREATE INDEX fax_records_matter ON fax_records (matter_id);
CREATE INDEX fax_records_people ON fax_records (sender_id, assigned_id);

-- Uploaded documents (in the order they'll be sent), the final submitted PDF, received PDFs, and the cover sheet logo.
-- Stored in the database, like other Momentum files, so the encrypted backups include them.
CREATE TABLE fax_documents (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL DEFAULT 'jdco',
  fax_id TEXT REFERENCES fax_records(id),
  kind TEXT NOT NULL CHECK (kind IN ('upload', 'final', 'inbound', 'logo')),
  position INTEGER NOT NULL DEFAULT 0,
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  pages INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  data BLOB NOT NULL,
  uploaded_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL
);
CREATE INDEX fax_documents_fax ON fax_documents (fax_id, kind, position);

-- Each submission to the carrier. A retry is a new attempt with the same final PDF.
CREATE TABLE fax_transmissions (
  id TEXT PRIMARY KEY,
  fax_id TEXT NOT NULL REFERENCES fax_records(id),
  attempt INTEGER NOT NULL,
  provider TEXT NOT NULL,
  provider_ref TEXT,                               -- carrier fax id
  status TEXT NOT NULL CHECK (status IN ('Submitting', 'Queued', 'Sending', 'Delivered', 'Failed', 'Unknown', 'Cancelled')),
  failure_reason TEXT NOT NULL DEFAULT '',
  pages_sent INTEGER,
  duration_secs INTEGER,
  started_at TEXT,                                 -- carrier "sending started"
  completed_at TEXT,
  requested_by TEXT REFERENCES members(id),        -- NULL = automatic retry
  submitted_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (fax_id, attempt)
);
CREATE UNIQUE INDEX fax_transmissions_ref ON fax_transmissions (provider, provider_ref) WHERE provider_ref IS NOT NULL;

-- Carrier webhooks exactly as received (the original provider evidence). The event id makes duplicates harmless.
CREATE TABLE fax_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  provider_ref TEXT,
  occurred_at TEXT,
  payload TEXT NOT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  tries INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  fax_id TEXT REFERENCES fax_records(id),
  UNIQUE (provider, event_id)
);
CREATE INDEX fax_events_pending ON fax_events (processed_at, received_at);

-- Assignment history (who assigned what to whom, and when).
CREATE TABLE fax_assignments (
  id TEXT PRIMARY KEY,
  fax_id TEXT NOT NULL REFERENCES fax_records(id),
  assigned_id TEXT REFERENCES members(id),
  matter_id TEXT REFERENCES matters(id),
  note TEXT NOT NULL DEFAULT '',
  assigned_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL
);

-- Every email Momentum sends about faxes; `key` stops the same notice going twice.
CREATE TABLE fax_notifications (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL DEFAULT 'jdco',
  key TEXT NOT NULL UNIQUE,
  fax_id TEXT REFERENCES fax_records(id),
  kind TEXT NOT NULL,
  recipients TEXT NOT NULL,                        -- JSON array
  subject TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Sent', 'Failed', 'Skipped')),
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

-- Append-only audit trail. Each row's hash covers the previous row's hash, so any edit or deletion breaks the chain.
CREATE TABLE fax_audit_logs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  org TEXT NOT NULL DEFAULT 'jdco',
  at TEXT NOT NULL,
  actor_id TEXT REFERENCES members(id),            -- NULL = Momentum itself (scheduler, carrier events)
  fax_id TEXT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE TRIGGER fax_audit_no_update BEFORE UPDATE ON fax_audit_logs BEGIN SELECT RAISE(ABORT, 'The fax audit log cannot be changed.'); END;
CREATE TRIGGER fax_audit_no_delete BEFORE DELETE ON fax_audit_logs BEGIN SELECT RAISE(ABORT, 'The fax audit log cannot be deleted.'); END;
