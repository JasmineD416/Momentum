-- Entries people add to the team calendar themselves, alongside the dates Momentum already shows (work deadlines,
-- campaigns, marketing follow-ups and, for JD&Co staff, PNC dates). Each has a category, which sets its colour.
CREATE TABLE calendar_entries (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('Marketing', 'Firm announcement', 'Staff off work', 'Urgent legal reminder', 'General')),
  title TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,                           -- the same as start_date for a single day
  start_time TEXT NOT NULL DEFAULT '',              -- 'HH:MM' New York time, or '' for all day
  notes TEXT NOT NULL DEFAULT '',
  member_id TEXT REFERENCES members(id),            -- Staff off work: who is away
  created_by TEXT NOT NULL REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX calendar_entries_dates ON calendar_entries(start_date, end_date);
