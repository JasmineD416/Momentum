-- Phone system (Telnyx TeXML): Ontario and Alberta lines, live-answer routing with rollover, voicemail and the after-hours AI agent.
-- Calls land on the matching PNC or client, and inbound calls appear in the PNC's contact history.

-- Settings edited by administrators (shifts, backups, ring time, holidays, lines, greetings). JSON, see src/worker/phone/settings.ts.
CREATE TABLE phone_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL DEFAULT '{}',
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);

-- The username of each person's Telnyx SIP credential connection (their softphone login).
ALTER TABLE members ADD COLUMN sip_username TEXT NOT NULL DEFAULT '';

-- One row per inbound call.
CREATE TABLE calls (
  id TEXT PRIMARY KEY,
  call_sid TEXT NOT NULL UNIQUE,                    -- Telnyx's call id
  line TEXT NOT NULL,                               -- ontario | alberta | direct:<person>
  from_number TEXT NOT NULL DEFAULT '',             -- +1XXXXXXXXXX
  to_number TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  ended_at TEXT,
  route_mode TEXT NOT NULL,                         -- live | after_hours | voicemail
  shift TEXT NOT NULL DEFAULT '',
  outcome TEXT,                                     -- answered | voicemail | missed | ai (NULL while in progress)
  answered_by TEXT,                                 -- person key from the settings, e.g. jomel
  answered_member_id TEXT REFERENCES members(id),
  answered_role TEXT,                               -- primary | backup
  answered_at TEXT,
  wait_seconds INTEGER,
  talk_seconds INTEGER,
  busy_skipped TEXT NOT NULL DEFAULT '',            -- people skipped because they were on or ringing with another call
  voicemail_box TEXT,                               -- ontario | alberta | direct:<person>
  voicemail_seconds INTEGER,
  recording_url TEXT,                               -- Telnyx's (expiring) link; the audio itself is copied into call_recordings
  recording_status TEXT NOT NULL DEFAULT '',        -- '' | Pending | Saved | Failed
  recording_attempts INTEGER NOT NULL DEFAULT 0,
  recording_error TEXT NOT NULL DEFAULT '',
  transcript TEXT NOT NULL DEFAULT '',
  ai_message TEXT,                                  -- JSON: what the after-hours AI agent collected
  pnc_id TEXT REFERENCES pncs(id),
  client_id TEXT REFERENCES clients(id),
  created_at TEXT NOT NULL
);
CREATE INDEX calls_started ON calls(started_at);
CREATE INDEX calls_pnc ON calls(pnc_id);
CREATE INDEX calls_client ON calls(client_id);
CREATE INDEX calls_from ON calls(from_number, started_at);
CREATE INDEX calls_recording ON calls(recording_status) WHERE recording_status IN ('Pending', 'Failed');

-- One row per ring attempt.
CREATE TABLE call_legs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL REFERENCES calls(id),
  agent TEXT NOT NULL,                              -- person key
  member_id TEXT REFERENCES members(id),
  role TEXT NOT NULL,                               -- primary | backup
  started_at TEXT NOT NULL,
  answered_at TEXT,
  ended_at TEXT,
  result TEXT
);
CREATE INDEX call_legs_call ON call_legs(call_id, agent);
CREATE INDEX call_legs_busy ON call_legs(agent, ended_at);

-- Voicemail audio, kept in Momentum (Telnyx's links expire). Never emailed as the only copy.
CREATE TABLE call_recordings (
  call_id TEXT PRIMARY KEY REFERENCES calls(id),
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL
);

-- Phone numbers as their last 10 digits, whatever format they were typed in, for matching callers. Kept up to date by SQLite itself.
ALTER TABLE pncs ADD COLUMN phone_digits TEXT GENERATED ALWAYS AS
  (substr(replace(replace(replace(replace(replace(replace(replace(phone, ' ', ''), '-', ''), '(', ''), ')', ''), '.', ''), '+', ''), '/', ''), -10)) VIRTUAL;
CREATE INDEX pncs_phone_digits ON pncs(phone_digits);
ALTER TABLE clients ADD COLUMN phone_digits TEXT GENERATED ALWAYS AS
  (substr(replace(replace(replace(replace(replace(replace(replace(phone, ' ', ''), '-', ''), '(', ''), ')', ''), '.', ''), '+', ''), '/', ''), -10)) VIRTUAL;
CREATE INDEX clients_phone_digits ON clients(phone_digits);

-- Contact history: inbound calls are logged by the phone system, so the staff member can be blank (missed calls, voicemails),
-- and each row says which way it went. Existing rows are the firm's own outreach.
CREATE TABLE attempts_new (
  id TEXT PRIMARY KEY,
  pnc_id TEXT NOT NULL REFERENCES pncs(id),
  at TEXT NOT NULL,
  method TEXT NOT NULL,
  outcome TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  actor_id TEXT REFERENCES members(id),             -- the staff member who logged it or answered the call; NULL for missed calls and voicemails
  historical_staff TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'out' CHECK (direction IN ('out', 'in')),
  call_id TEXT REFERENCES calls(id)
);
INSERT INTO attempts_new (id, pnc_id, at, method, outcome, notes, actor_id, historical_staff, created_at)
  SELECT id, pnc_id, at, method, outcome, notes, actor_id, historical_staff, created_at FROM attempts;
DROP TABLE attempts;
ALTER TABLE attempts_new RENAME TO attempts;
CREATE INDEX attempts_pnc ON attempts(pnc_id);
CREATE UNIQUE INDEX attempts_call ON attempts(call_id) WHERE call_id IS NOT NULL;
