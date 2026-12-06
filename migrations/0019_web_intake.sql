-- Website enquiries: the firm website's contact form posts each submission to a secret webhook link, which adds a PNC.
-- Only a hash of each link's secret is stored; the full link is shown once, when it's created.

CREATE TABLE intake_links (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,                               -- e.g. "jasminedayalaw.com contact form"
  token_hash TEXT NOT NULL UNIQUE,                  -- SHA-256 of the secret in the link
  active INTEGER NOT NULL DEFAULT 1,
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  revoked_by TEXT REFERENCES members(id),
  revoked_at TEXT
);

-- Which website link a PNC came from (NULL for PNCs entered by staff or imported).
ALTER TABLE pncs ADD COLUMN web_link_id TEXT REFERENCES intake_links(id);
CREATE INDEX pncs_web ON pncs(web_link_id, created_at);
