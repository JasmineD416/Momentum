-- JD Publishing › Publishing Studio: every book from manuscript to KDP and later editions.
-- Series → Book → Version (country / province or state; books with no jurisdiction have one general version) → Edition → files.
-- Feedback, tasks, the checklist, formats and approvals belong to an edition. Nothing is overwritten: each manuscript upload
-- is a new revision, a new edition or version is a new record, and the activity log is append-only.

CREATE TABLE pub_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  author_id TEXT REFERENCES members(id),          -- author, content reviewer and final approver (the Owner when not set)
  production_id TEXT REFERENCES members(id),      -- production editor: formatting, files, covers, KDP
  notify_from_email TEXT NOT NULL DEFAULT '',
  updated_at TEXT
);
INSERT INTO pub_settings (id) VALUES (1);

CREATE TABLE pub_prefs (
  member_id TEXT PRIMARY KEY REFERENCES members(id),
  email_mode TEXT NOT NULL DEFAULT 'off' CHECK (email_mode IN ('off', 'instant', 'digest')),
  reminder_days INTEGER NOT NULL DEFAULT 2 CHECK (reminder_days BETWEEN 0 AND 30),
  last_digest TEXT NOT NULL DEFAULT ''
);

CREATE TABLE pub_series (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  accent TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE pub_books (
  id TEXT PRIMARY KEY,
  series_id TEXT REFERENCES pub_series(id),       -- NULL for a standalone book
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,       -- e.g. JDK-001 (an internal ID, not an ISBN)
  title TEXT NOT NULL,
  sequence INTEGER,
  legal INTEGER NOT NULL DEFAULT 0,               -- legal publication: review dates are tracked on each edition
  archived_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE pub_versions (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES pub_books(id),
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,       -- e.g. HOI-001-US, or the book code for a general version
  country TEXT NOT NULL DEFAULT '',               -- '' = general (no jurisdiction)
  region TEXT NOT NULL DEFAULT '',                -- province or state scope, '' = whole country
  archived_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE pub_editions (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES pub_versions(id),
  number INTEGER NOT NULL CHECK (number >= 1),
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,       -- e.g. JDK-001-E02
  previous_edition_id TEXT REFERENCES pub_editions(id),
  status TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'Normal' CHECK (priority IN ('Low', 'Normal', 'High', 'Urgent')),
  owner_id TEXT REFERENCES members(id),           -- the one primary next-action owner
  assigned_at TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL DEFAULT '',
  target_release TEXT NOT NULL DEFAULT '',
  release_date TEXT NOT NULL DEFAULT '',          -- actual release
  confirm_note TEXT NOT NULL DEFAULT '',          -- assumptions still to confirm
  description TEXT NOT NULL DEFAULT '',
  author_bio TEXT NOT NULL DEFAULT '',
  keywords TEXT NOT NULL DEFAULT '',
  categories TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  manuscript_rev INTEGER NOT NULL DEFAULT 0,      -- last manuscript revision number (V01, V02…)
  approved_file_id TEXT,
  approved_at TEXT,
  approved_by TEXT REFERENCES members(id),
  legal_reviewer_id TEXT REFERENCES members(id),
  law_current_as_of TEXT NOT NULL DEFAULT '',
  last_review TEXT NOT NULL DEFAULT '',
  next_review TEXT NOT NULL DEFAULT '',
  update_required INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  last_activity_at TEXT NOT NULL,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  UNIQUE (version_id, number)
);
CREATE INDEX pub_editions_owner ON pub_editions(owner_id);

CREATE TABLE pub_files (
  id TEXT PRIMARY KEY,
  edition_id TEXT NOT NULL REFERENCES pub_editions(id),
  category TEXT NOT NULL,
  revision INTEGER,                               -- manuscript revision number; NULL for covers, proofs and other files
  file_name TEXT NOT NULL DEFAULT '',
  content_type TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  data BLOB,
  link TEXT NOT NULL DEFAULT '',                  -- a Box or other secure storage link, instead of (or as well as) a file
  note TEXT NOT NULL DEFAULT '',
  uploaded_by TEXT REFERENCES members(id),
  uploaded_at TEXT NOT NULL,
  UNIQUE (edition_id, revision)
);
CREATE INDEX pub_files_edition ON pub_files(edition_id);

CREATE TABLE pub_feedback (
  id TEXT PRIMARY KEY,
  edition_id TEXT NOT NULL REFERENCES pub_editions(id),
  parent_id TEXT REFERENCES pub_feedback(id),     -- replies
  kind TEXT NOT NULL DEFAULT 'comment' CHECK (kind IN ('comment', 'revision')),
  author_id TEXT REFERENCES members(id),
  body TEXT NOT NULL,
  file_id TEXT REFERENCES pub_files(id),          -- the manuscript version it is about
  assignee_id TEXT REFERENCES members(id),
  due_date TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'Normal',
  mentions TEXT NOT NULL DEFAULT '[]',
  resolved_at TEXT,
  resolved_by TEXT REFERENCES members(id),
  resolution TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  edited_at TEXT
);
CREATE INDEX pub_feedback_edition ON pub_feedback(edition_id);

CREATE TABLE pub_feedback_history (
  id TEXT PRIMARY KEY,
  feedback_id TEXT NOT NULL REFERENCES pub_feedback(id),
  body TEXT NOT NULL,
  replaced_at TEXT NOT NULL,
  replaced_by TEXT REFERENCES members(id)
);

CREATE TABLE pub_checklist (
  id TEXT PRIMARY KEY,
  edition_id TEXT NOT NULL REFERENCES pub_editions(id),
  sort INTEGER NOT NULL,
  item TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('pre', 'post')),   -- 'pre' items must be done (or not applicable) before KDP submission
  format TEXT NOT NULL DEFAULT '',
  owner_id TEXT REFERENCES members(id),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'na')),
  note TEXT NOT NULL DEFAULT '',
  done_by TEXT REFERENCES members(id),
  done_at TEXT
);
CREATE INDEX pub_checklist_edition ON pub_checklist(edition_id);

CREATE TABLE pub_formats (
  id TEXT PRIMARY KEY,
  edition_id TEXT NOT NULL REFERENCES pub_editions(id),
  format TEXT NOT NULL,
  isbn TEXT NOT NULL DEFAULT '',
  asin TEXT NOT NULL DEFAULT '',
  marketplace TEXT NOT NULL DEFAULT 'Amazon.com',
  price_cents INTEGER,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency IN ('CAD', 'USD')),
  submitted_on TEXT NOT NULL DEFAULT '',
  published_on TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Planned' CHECK (status IN ('Planned', 'Submitted', 'Live', 'Not planned', 'Unpublished')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE pub_approvals (
  id TEXT PRIMARY KEY,
  edition_id TEXT NOT NULL REFERENCES pub_editions(id),
  file_id TEXT NOT NULL REFERENCES pub_files(id),
  approved_by TEXT REFERENCES members(id),
  approved_at TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  revoked_at TEXT,
  revoked_reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE pub_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  edition_id TEXT NOT NULL REFERENCES pub_editions(id),
  at TEXT NOT NULL,
  actor_id TEXT REFERENCES members(id),
  kind TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX pub_activity_edition ON pub_activity(edition_id, id);
-- Append-only: the log can't be changed or removed.
CREATE TRIGGER pub_activity_no_update BEFORE UPDATE ON pub_activity BEGIN SELECT RAISE(ABORT, 'The activity log is append-only.'); END;
CREATE TRIGGER pub_activity_no_delete BEFORE DELETE ON pub_activity BEGIN SELECT RAISE(ABORT, 'The activity log is append-only.'); END;

CREATE TABLE pub_notices (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  edition_id TEXT REFERENCES pub_editions(id),
  key TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  read_at TEXT,
  emailed_at TEXT,
  UNIQUE (member_id, key)
);
CREATE INDEX pub_notices_member ON pub_notices(member_id, read_at);

-- The starting portfolio from the Publishing Studio specification (Dec 4, 2026): 4 series, 15 books, 18 versions, 21 editions.
INSERT INTO pub_series (id, code, name, accent, sort, created_at) VALUES
  ('ps-pl', 'PL', 'The Private Lender’s Series', '#2f5d8a', 1, '2026-12-04T00:00:00Z'),
  ('ps-jdk', 'JDK', 'JD in the Kitchen', '#a08a6e', 2, '2026-12-04T00:00:00Z'),
  ('ps-lg', 'LG', 'The Law Girl Series', '#e0218a', 3, '2026-12-04T00:00:00Z'),
  ('ps-hoi', 'HOI', 'The Home Owners Insurance Series', '#5b2a86', 4, '2026-12-04T00:00:00Z');

INSERT INTO pub_books (id, series_id, code, title, sequence, legal, created_at) VALUES
  ('pb-pl-001', 'ps-pl', 'PL-001', 'The Private Lender’s Insurance Handbook', 1, 1, '2026-12-04T00:00:00Z'),
  ('pb-pl-002', 'ps-pl', 'PL-002', 'The Private Lender’s Licensing Handbook', 2, 1, '2026-12-04T00:00:00Z'),
  ('pb-pl-003', 'ps-pl', 'PL-003', 'The Private Lender’s Legal Handbook', 3, 1, '2026-12-04T00:00:00Z'),
  ('pb-pl-004', 'ps-pl', 'PL-004', 'The Cross-Border Private Lender’s Handbook', 4, 1, '2026-12-04T00:00:00Z'),
  ('pb-jdk-001', 'ps-jdk', 'JDK-001', 'Cookbook #1', 1, 0, '2026-12-04T00:00:00Z'),
  ('pb-jdk-002', 'ps-jdk', 'JDK-002', 'Cookbook #2', 2, 0, '2026-12-04T00:00:00Z'),
  ('pb-jdk-003', 'ps-jdk', 'JDK-003', 'Cookbook #3', 3, 0, '2026-12-04T00:00:00Z'),
  ('pb-jdk-004', 'ps-jdk', 'JDK-004', 'Entrées', 4, 0, '2026-12-04T00:00:00Z'),
  ('pb-jdk-005', 'ps-jdk', 'JDK-005', 'Entrées and Breads', 5, 0, '2026-12-04T00:00:00Z'),
  ('pb-lg-001', 'ps-lg', 'LG-001', 'Law Girl’s Bump in the Road', 1, 0, '2026-12-04T00:00:00Z'),
  ('pb-lg-002', 'ps-lg', 'LG-002', 'Law Girl Meets Her Match', 2, 0, '2026-12-04T00:00:00Z'),
  ('pb-lg-003', 'ps-lg', 'LG-003', 'Law Girl Meets the Men of OC', 3, 0, '2026-12-04T00:00:00Z'),
  ('pb-hoi-001', 'ps-hoi', 'HOI-001', 'The Home Owner’s Insurance Handbook', 1, 1, '2026-12-04T00:00:00Z'),
  ('pb-hoi-002', 'ps-hoi', 'HOI-002', 'The Home Owner’s Insurance Handbook – Practitioner’s Guide', 2, 1, '2026-12-04T00:00:00Z'),
  ('pb-hoi-003', 'ps-hoi', 'HOI-003', 'Adulting 101 – Insurance', 3, 1, '2026-12-04T00:00:00Z');

-- General versions share the book's code; the insurance series has a Canadian and a US version of each book.
INSERT INTO pub_versions (id, book_id, code, country, region, created_at)
  SELECT 'pv-' || substr(id, 4), id, code, '', '', created_at FROM pub_books WHERE series_id <> 'ps-hoi';
INSERT INTO pub_versions (id, book_id, code, country, region, created_at)
  SELECT 'pv-' || substr(id, 4) || '-' || lower(c.country), id, code || '-' || c.country, c.country, '', created_at
  FROM pub_books, (SELECT 'CA' AS country UNION ALL SELECT 'US') c WHERE series_id = 'ps-hoi';

INSERT INTO pub_editions (id, version_id, number, code, status, confirm_note, last_activity_at, created_at, updated_at)
  SELECT 'pe-' || substr(v.id, 4) || '-e01', v.id, 1, v.code || '-E01',
    CASE WHEN b.series_id = 'ps-pl' THEN 'To confirm'
         WHEN b.code IN ('JDK-001', 'JDK-002', 'JDK-003', 'LG-001') THEN 'Published'
         ELSE 'In development' END,
    CASE WHEN b.series_id = 'ps-pl' THEN 'Confirm status and that this is the first edition.'
         WHEN b.code IN ('JDK-001', 'JDK-002', 'JDK-003') THEN 'Confirm the exact cookbook title.'
         WHEN b.code = 'LG-002' THEN 'Confirm the official title (“Meets Her Match” uses normalized grammar).'
         WHEN v.country = 'CA' THEN 'Canadian designation is inferred; confirm. Confirm first-edition assumption.'
         WHEN b.code IN ('JDK-004', 'JDK-005', 'LG-001', 'LG-003') OR v.country = 'US' THEN 'Confirm first-edition assumption.'
         ELSE '' END,
    '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z'
  FROM pub_versions v JOIN pub_books b ON b.id = v.book_id;
-- Second editions of the first three cookbooks, linked to the published first editions.
INSERT INTO pub_editions (id, version_id, number, code, previous_edition_id, status, confirm_note, last_activity_at, created_at, updated_at)
  SELECT 'pe-' || substr(v.id, 4) || '-e02', v.id, 2, v.code || '-E02', 'pe-' || substr(v.id, 4) || '-e01', 'In development', 'Confirm the exact cookbook title.',
    '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z'
  FROM pub_versions v WHERE v.code IN ('JDK-001', 'JDK-002', 'JDK-003');

-- KDP readiness checklists for every edition not yet published; the cookbook second editions get their own list.
INSERT INTO pub_checklist (id, edition_id, sort, item, phase)
  SELECT e.id || '-c' || i.sort, e.id, i.sort, i.item, i.phase FROM pub_editions e, (
    SELECT 1 AS sort, 'Manuscript complete' AS item, 'pre' AS phase UNION ALL
    SELECT 2, 'Copyright and disclaimer pages approved', 'pre' UNION ALL
    SELECT 3, 'Interior formatting complete', 'pre' UNION ALL
    SELECT 4, 'Cover approved', 'pre' UNION ALL
    SELECT 5, 'Author bio and book description approved', 'pre' UNION ALL
    SELECT 6, 'Keywords and categories selected', 'pre' UNION ALL
    SELECT 7, 'ISBN assigned (where applicable)', 'pre' UNION ALL
    SELECT 8, 'Digital preview and print proof reviewed (where applicable)', 'pre' UNION ALL
    SELECT 9, 'Pricing approved', 'pre' UNION ALL
    SELECT 10, 'Final author approval', 'pre' UNION ALL
    SELECT 11, 'KDP upload', 'post' UNION ALL
    SELECT 12, 'Publication verified', 'post' UNION ALL
    SELECT 13, 'Amazon listing and identifiers recorded', 'post' UNION ALL
    SELECT 14, 'Marketing notified', 'post') i
  WHERE e.status <> 'Published' AND e.number = 1;
INSERT INTO pub_checklist (id, edition_id, sort, item, phase)
  SELECT e.id || '-c' || i.sort, e.id, i.sort, i.item, i.phase FROM pub_editions e, (
    SELECT 1 AS sort, 'Updated formatting' AS item, 'pre' AS phase UNION ALL
    SELECT 2, 'Revised layouts', 'pre' UNION ALL
    SELECT 3, 'Additional recipes incorporated', 'pre' UNION ALL
    SELECT 4, 'Contents and photographs reviewed', 'pre' UNION ALL
    SELECT 5, 'Cover and copyright / edition details updated', 'pre' UNION ALL
    SELECT 6, 'Author review', 'pre' UNION ALL
    SELECT 7, 'Final author approval', 'pre' UNION ALL
    SELECT 8, 'KDP upload', 'post' UNION ALL
    SELECT 9, 'Publication verified', 'post' UNION ALL
    SELECT 10, 'Amazon listing and identifiers recorded', 'post' UNION ALL
    SELECT 11, 'Marketing notified', 'post') i
  WHERE e.number = 2;

INSERT INTO pub_activity (edition_id, at, actor_id, kind, detail)
  SELECT id, '2026-12-04T00:00:00Z', NULL, 'Added', 'Added from the Publishing Studio specification (Dec 4, 2026), status ' || status || '.' FROM pub_editions;
