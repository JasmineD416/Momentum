-- Team › Task trackers: each person's own task list (replaces the per-person sheets of the JDCo task tracker spreadsheet).
-- Everyone's tracker is visible to the team, except the Owner's, which only the Owner sees.
-- Anyone can add a task to a teammate's tracker (added_by records who), so work can be assigned and shared.
CREATE TABLE personal_tasks (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),     -- whose tracker it's on
  task_date TEXT NOT NULL,                            -- the date it was done or started (spreadsheet "Date")
  brand TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,                                -- spreadsheet "Task / Activity"
  status TEXT NOT NULL DEFAULT 'Not started' CHECK (status IN ('Not started', 'In progress', 'Completed')),
  due_date TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  added_by TEXT REFERENCES members(id),
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX personal_tasks_member ON personal_tasks (member_id, status, task_date);
