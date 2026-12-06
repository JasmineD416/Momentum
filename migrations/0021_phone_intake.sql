-- Phone system, Phase 2: new callers become PNCs, unmatched calls, and intake alerts and emails.

ALTER TABLE calls ADD COLUMN caller_name TEXT NOT NULL DEFAULT '';      -- caller ID name from Telnyx, when it sends one
ALTER TABLE calls ADD COLUMN pnc_created INTEGER NOT NULL DEFAULT 0;    -- 1 = this call created its PNC
ALTER TABLE calls ADD COLUMN handled_at TEXT;                           -- someone marked the missed call / voicemail / message as dealt with
ALTER TABLE calls ADD COLUMN handled_by TEXT REFERENCES members(id);
ALTER TABLE calls ADD COLUMN emailed TEXT NOT NULL DEFAULT '';          -- the outcome intake was last emailed about ('' = none)
ALTER TABLE calls ADD COLUMN email_error TEXT NOT NULL DEFAULT '';
ALTER TABLE calls ADD COLUMN unmatched_dismissed_at TEXT;               -- "not a client": removed from Unmatched calls
ALTER TABLE calls ADD COLUMN unmatched_dismissed_by TEXT REFERENCES members(id);
CREATE INDEX calls_followup ON calls(outcome, handled_at, started_at);
