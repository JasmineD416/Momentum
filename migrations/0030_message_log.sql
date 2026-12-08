-- Message tracker: incoming calls, voicemails, emails and other messages that aren't PNCs, so each one is
-- written down, given to someone to answer, and marked when it has been answered. JD&Co Law Firm staff only.
CREATE TABLE message_log (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,                        -- when it came in (ISO, UTC)
  channel TEXT NOT NULL CHECK (channel IN ('Phone call', 'Voicemail', 'Email', 'Text message', 'In person', 'Other')),
  from_name TEXT NOT NULL,
  from_type TEXT NOT NULL DEFAULT '',               -- client, opposing counsel, court, ...
  organization TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  regarding TEXT NOT NULL DEFAULT '',               -- file number or matter, or a short subject
  message TEXT NOT NULL DEFAULT '',
  for_member_id TEXT NOT NULL REFERENCES members(id),  -- who needs to answer it
  urgency TEXT NOT NULL DEFAULT 'Normal' CHECK (urgency IN ('Normal', 'Urgent')),
  respond_by TEXT NOT NULL DEFAULT '',              -- YYYY-MM-DD, optional
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'In progress', 'Responded', 'No response needed')),
  response_method TEXT NOT NULL DEFAULT '',
  response_notes TEXT NOT NULL DEFAULT '',
  responded_at TEXT,
  responded_by TEXT REFERENCES members(id),
  created_by TEXT NOT NULL REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX message_log_open ON message_log(status, for_member_id);
CREATE INDEX message_log_received ON message_log(received_at);
