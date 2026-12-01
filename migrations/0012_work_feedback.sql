-- Team workspace feedback: a "Needs revisions" status, and a feedback thread on each work item.
-- Administrators send work back with feedback; the people assigned revise it and send it for review again.

-- SQLite can't change a CHECK constraint in place, so the tasks table is rebuilt with the new status allowed.
-- task_assignees points at tasks, so its rows are set aside first and put back afterwards (nothing is lost).
CREATE TABLE task_assignees_keep AS SELECT task_id, member_id, position FROM task_assignees;
DROP TABLE task_assignees;

CREATE TABLE tasks_new (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  brand TEXT NOT NULL DEFAULT '',
  work_type TEXT NOT NULL DEFAULT '',
  assignee_id TEXT REFERENCES members(id),
  due_date TEXT NOT NULL DEFAULT '',                -- due or publication date
  priority TEXT NOT NULL DEFAULT 'Normal',
  brief TEXT NOT NULL DEFAULT '',
  creative_link TEXT NOT NULL DEFAULT '',
  published_link TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('Planned', 'In progress', 'Ready for review', 'Needs revisions', 'Approved', 'Published', 'Completed')),
  campaign_id TEXT REFERENCES campaigns(id),
  approved_by TEXT REFERENCES members(id),
  approved_at TEXT,
  completed_at TEXT,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
INSERT INTO tasks_new (id, title, brand, work_type, assignee_id, due_date, priority, brief, creative_link, published_link, status, campaign_id, approved_by, approved_at, completed_at, created_by, created_at, updated_at, rev)
  SELECT id, title, brand, work_type, assignee_id, due_date, priority, brief, creative_link, published_link, status, campaign_id, approved_by, approved_at, completed_at, created_by, created_at, updated_at, rev FROM tasks;
DROP TABLE tasks;
ALTER TABLE tasks_new RENAME TO tasks;
CREATE INDEX tasks_due ON tasks(due_date);
CREATE INDEX tasks_campaign ON tasks(campaign_id);

CREATE TABLE task_assignees (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id),
  position INTEGER NOT NULL DEFAULT 0,             -- order they were chosen in
  PRIMARY KEY (task_id, member_id)
);
CREATE INDEX task_assignees_member ON task_assignees(member_id);
INSERT INTO task_assignees (task_id, member_id, position) SELECT task_id, member_id, position FROM task_assignees_keep;
DROP TABLE task_assignees_keep;

-- The feedback thread. kind: 'comment' (anyone), 'revisions' (an administrator sending work back),
-- or 'status' (a record that the work moved, e.g. sent for review or approved; body holds the new status).
CREATE TABLE task_feedback (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL CHECK (kind IN ('comment', 'revisions', 'status')),
  body TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX task_feedback_task ON task_feedback(task_id, created_at);
