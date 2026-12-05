-- Accounting › Corporations: the corporations chart (Active, Inactive once its asset is sold, Closed once the corporation is shut down)
-- and the income tax filing tracker (CRA for Canadian corporations, IRS for American ones).

CREATE TABLE corporations (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'closed')),
  name TEXT NOT NULL,
  country TEXT NOT NULL DEFAULT 'CA' CHECK (country IN ('CA', 'US')),   -- CA files with the CRA, US with the IRS
  business_number TEXT NOT NULL DEFAULT '',        -- CRA business number (BN), or the EIN for an American corporation
  pin_sealed TEXT,                                  -- the PIN, encrypted (AES-GCM, key held only by the server)
  description TEXT NOT NULL DEFAULT '',
  assets TEXT NOT NULL DEFAULT '',                  -- assets held
  fiscal_year_end TEXT NOT NULL DEFAULT '',         -- MM-DD, e.g. 12-31
  comments TEXT NOT NULL DEFAULT '',
  status_date TEXT NOT NULL DEFAULT '',             -- when it became inactive or closed
  status_note TEXT NOT NULL DEFAULT '',             -- e.g. which asset was sold
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX corporations_status ON corporations(status);

CREATE TABLE corporation_history (
  id TEXT PRIMARY KEY,
  corporation_id TEXT NOT NULL REFERENCES corporations(id),
  at TEXT NOT NULL,
  actor_id TEXT REFERENCES members(id),
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX corporation_history_corp ON corporation_history(corporation_id, at);

CREATE TABLE tax_filings (
  id TEXT PRIMARY KEY,
  corporation_id TEXT NOT NULL REFERENCES corporations(id),
  authority TEXT NOT NULL CHECK (authority IN ('CRA', 'IRS')),
  year_end TEXT NOT NULL,                           -- the fiscal year end the return covers (YYYY-MM-DD)
  form TEXT NOT NULL DEFAULT '',                    -- e.g. T2, 1120, 5472
  status TEXT NOT NULL DEFAULT 'Not started',
  owner_id TEXT REFERENCES members(id),
  preparer TEXT NOT NULL DEFAULT '',                -- accountant or firm preparing it
  due_date TEXT NOT NULL DEFAULT '',                -- filing deadline
  payment_due TEXT NOT NULL DEFAULT '',             -- balance-owing deadline
  extended_to TEXT NOT NULL DEFAULT '',
  filed_on TEXT NOT NULL DEFAULT '',
  confirmation TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'CAD' CHECK (currency IN ('CAD', 'USD')),
  amount_cents INTEGER,                             -- balance owing (negative = refund); NULL = not known
  paid_on TEXT NOT NULL DEFAULT '',
  assessed_on TEXT NOT NULL DEFAULT '',             -- notice of assessment / acceptance received
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  UNIQUE (corporation_id, year_end, form)
);
CREATE INDEX tax_filings_due ON tax_filings(due_date);
