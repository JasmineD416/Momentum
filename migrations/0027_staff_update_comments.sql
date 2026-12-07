-- Feedback and replies on staff updates: a conversation between the author and the people who review their updates.
-- Comments stay when the update is edited (unlike the review mark, which is cleared so it always matches what was reviewed).
CREATE TABLE staff_report_comments (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL REFERENCES staff_reports(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  section TEXT NOT NULL DEFAULT '',                 -- '' = the whole update; else the part it answers (completed, blockers, decisions...)
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX staff_report_comments_report ON staff_report_comments(report_id, created_at);

-- When each person last read a conversation, so new feedback and replies show in the Attention Centre until read.
CREATE TABLE staff_report_reads (
  report_id TEXT NOT NULL REFERENCES staff_reports(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  read_at TEXT NOT NULL,
  PRIMARY KEY (report_id, member_id)
);
