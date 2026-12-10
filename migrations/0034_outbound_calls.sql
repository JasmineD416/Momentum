-- Outgoing calls placed from Momentum through Twilio: Twilio rings the staff member's cell, they press 1, and Twilio
-- connects them to the number, showing the line's Twilio number. Kept apart from `calls` (incoming) so the call
-- reports and "needs a call back" stay about incoming calls.
CREATE TABLE outbound_calls (
  id TEXT PRIMARY KEY,
  call_sid TEXT UNIQUE,                                 -- Twilio's id for the call to the staff member's cell (NULL until Twilio accepts it)
  member_id TEXT NOT NULL REFERENCES members(id),       -- who placed it
  line TEXT NOT NULL,                                   -- ontario | alberta
  from_number TEXT NOT NULL,                            -- the Twilio number the other person sees
  staff_number TEXT NOT NULL,                           -- the cell Twilio rang first
  to_number TEXT NOT NULL,
  pnc_id TEXT REFERENCES pncs(id),
  client_id TEXT REFERENCES clients(id),
  status TEXT NOT NULL,                                 -- calling-you | calling-them | connected | ended | no-answer | busy | you-missed | failed
  error TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  connected_at TEXT,
  ended_at TEXT,
  talk_seconds INTEGER,
  attempt_id TEXT,                                      -- the contact attempt logged on the PNC
  created_at TEXT NOT NULL
);
CREATE INDEX outbound_calls_started ON outbound_calls(started_at);
CREATE INDEX outbound_calls_member ON outbound_calls(member_id, started_at);
CREATE INDEX outbound_calls_pnc ON outbound_calls(pnc_id);
CREATE INDEX outbound_calls_client ON outbound_calls(client_id);
