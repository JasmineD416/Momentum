-- Calendar entries gain a "PNC meeting" category (JD&Co staff only), for meetings with potential new clients entered by hand.
-- Meetings recorded on a PNC itself (its meeting date and time) appear on the calendar automatically.
CREATE TABLE calendar_entries_new (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('Marketing', 'Firm announcement', 'Staff off work', 'Urgent legal reminder', 'PNC meeting', 'General')),
  title TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  start_time TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  member_id TEXT REFERENCES members(id),
  created_by TEXT NOT NULL REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
INSERT INTO calendar_entries_new SELECT id, category, title, start_date, end_date, start_time, notes, member_id, created_by, created_at, updated_by, updated_at, rev FROM calendar_entries;
DROP TABLE calendar_entries;
ALTER TABLE calendar_entries_new RENAME TO calendar_entries;
CREATE INDEX calendar_entries_dates ON calendar_entries(start_date, end_date);
