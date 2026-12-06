-- Phone system, Phase 3: the phone dashboard, and the nightly and weekly reports (phone numbers plus intake numbers).

-- Every PNC status change from now on, so a week's consults booked and clients retained can be counted by when they happened.
-- Kept by SQLite itself, so every way a PNC changes (forms, contact attempts, referrals, conversion, imports, website, phone) is covered.
CREATE TABLE pnc_status_history (
  id TEXT PRIMARY KEY,
  pnc_id TEXT NOT NULL REFERENCES pncs(id),
  at TEXT NOT NULL,
  from_status TEXT,                                 -- NULL when the PNC was added
  to_status TEXT NOT NULL
);
CREATE INDEX pnc_status_history_at ON pnc_status_history(at, to_status);
CREATE INDEX pnc_status_history_pnc ON pnc_status_history(pnc_id, at);

CREATE TRIGGER pnc_status_added AFTER INSERT ON pncs BEGIN
  INSERT INTO pnc_status_history (id, pnc_id, at, from_status, to_status)
  VALUES (lower(hex(randomblob(16))), NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL, NEW.status);
END;
CREATE TRIGGER pnc_status_changed AFTER UPDATE OF status ON pncs WHEN OLD.status IS NOT NEW.status BEGIN
  INSERT INTO pnc_status_history (id, pnc_id, at, from_status, to_status)
  VALUES (lower(hex(randomblob(16))), NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), OLD.status, NEW.status);
END;

-- Every follow-up date set on a PNC from now on, so "follow-ups due vs completed" can be counted for a week
-- (a follow-up disappears from the PNC once staff move it on).
CREATE TABLE pnc_follow_ups (
  id TEXT PRIMARY KEY,
  pnc_id TEXT NOT NULL REFERENCES pncs(id),
  due_date TEXT NOT NULL,                           -- YYYY-MM-DD
  set_at TEXT NOT NULL
);
CREATE INDEX pnc_follow_ups_due ON pnc_follow_ups(due_date);

CREATE TRIGGER pnc_follow_up_added AFTER INSERT ON pncs WHEN NEW.follow_up <> '' BEGIN
  INSERT INTO pnc_follow_ups (id, pnc_id, due_date, set_at) VALUES (lower(hex(randomblob(16))), NEW.id, NEW.follow_up, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;
CREATE TRIGGER pnc_follow_up_changed AFTER UPDATE OF follow_up ON pncs WHEN NEW.follow_up <> '' AND OLD.follow_up IS NOT NEW.follow_up BEGIN
  INSERT INTO pnc_follow_ups (id, pnc_id, due_date, set_at) VALUES (lower(hex(randomblob(16))), NEW.id, NEW.follow_up, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

-- Reports already sent (or tried), so each is sent once: ('nightly', '2026-12-07') or ('weekly', '2026-11-30' = the Monday it covers).
CREATE TABLE phone_reports_sent (
  kind TEXT NOT NULL CHECK (kind IN ('nightly', 'weekly')),
  period TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Sent',              -- Sent | Skipped | Failed
  error TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (kind, period)
);
