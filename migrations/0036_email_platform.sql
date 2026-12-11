-- Email campaigns, Phase 2 (EMAIL-CAMPAIGNS-SPEC.md §10): image library (uploads and Canva exports), custom fields,
-- sign-up forms with double opt-in, Owner override of the brand circuit breaker.

-- Images used in emails. Served publicly at /e/a/<id>/<hash> because email clients fetch them without signing in,
-- so this holds marketing images only. Metadata (EXIF, text chunks) is stripped on upload.
CREATE TABLE email_assets (
  id TEXT PRIMARY KEY,
  brand TEXT NOT NULL REFERENCES email_brands(id),
  name TEXT NOT NULL,
  content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/gif')),
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  data BLOB NOT NULL,
  alt TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'canva')),
  archived_at TEXT,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL
);
CREATE INDEX email_assets_brand ON email_assets(brand, created_at);

-- Extra contact fields a brand defines (for example "renewal_date"). Values live in subscribers.custom (JSON).
CREATE TABLE email_fields (
  brand TEXT NOT NULL REFERENCES email_brands(id),
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'text' CHECK (type IN ('text', 'number', 'date')),
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (brand, key)
);

-- Public sign-up forms. Consent is express and recorded only after the person confirms by email (double opt-in).
CREATE TABLE email_forms (
  id TEXT PRIMARY KEY,
  brand TEXT NOT NULL REFERENCES email_brands(id),
  name TEXT NOT NULL,
  fields TEXT NOT NULL DEFAULT '[]',               -- optional fields asked for, besides email: firstName, lastName, company…
  consent_wording TEXT NOT NULL,
  wording_version INTEGER NOT NULL DEFAULT 1,     -- goes up whenever the wording changes
  tags TEXT NOT NULL DEFAULT '[]',
  directory_id TEXT REFERENCES email_directories(id),
  redirect_url TEXT NOT NULL DEFAULT '',
  allowed_origins TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Paused')),
  submitted_count INTEGER NOT NULL DEFAULT 0,
  confirmed_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX email_forms_brand ON email_forms(brand);

-- Sign-ups waiting for the person to click the confirmation link. The token is random and stored only as a hash.
CREATE TABLE email_pending_optins (
  token_hash TEXT PRIMARY KEY,
  form_id TEXT NOT NULL REFERENCES email_forms(id),
  email TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  wording TEXT NOT NULL,
  wording_version INTEGER NOT NULL,
  page_url TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  confirmed_at TEXT
);
CREATE INDEX email_pending_form ON email_pending_optins(form_id, created_at);
CREATE INDEX email_pending_email ON email_pending_optins(email, created_at);

-- Circuit breaker: when a brand's spam complaints over 7 days pass 0.1%, a new mailing starts only with the Owner's override.
ALTER TABLE mailings ADD COLUMN breaker_override_by TEXT REFERENCES members(id);
ALTER TABLE mailings ADD COLUMN breaker_override_at TEXT;
