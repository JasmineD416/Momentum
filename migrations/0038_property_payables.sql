-- Properties: Accounts Payable. Each bill from a service provider (a Properties contact), with how the vendor takes payment.
-- Access: the "properties" division, like the rest of Properties.

CREATE TABLE property_payables (
  id TEXT PRIMARY KEY,
  no INTEGER NOT NULL UNIQUE,                       -- No. shown on the tracker: 1, 2, 3 …
  contact_id TEXT REFERENCES div_contacts(id),      -- the service provider in Properties contacts
  provider_name TEXT NOT NULL,                      -- copied from the contact when saved, so the row still reads right if the contact changes
  provider_company TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',             -- services provided
  service_date TEXT NOT NULL DEFAULT '',
  property_id TEXT REFERENCES properties(id),
  invoice_date TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL DEFAULT 0,          -- amount for the service, before HST
  no_hst INTEGER NOT NULL DEFAULT 0,                -- 1 = no HST charged
  hst_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,           -- amount + HST
  deposit_cents INTEGER,                            -- deposit already paid, if any; amount due = total − deposit
  invoice_link TEXT NOT NULL DEFAULT '',
  pay_method TEXT NOT NULL DEFAULT '' CHECK (pay_method IN ('', 'Credit card', 'E-transfer', 'Cash', 'EFT/Wire', 'Cheque')),
  card_how TEXT NOT NULL DEFAULT '' CHECK (card_how IN ('', 'Call in', 'They send a payment link', 'Link on the invoice or email')),
  card_fee_pct REAL,                                -- credit card processing fee, %
  etransfer_email TEXT NOT NULL DEFAULT '',         -- e-transfer address confirmed as acceptable
  bank_details TEXT NOT NULL DEFAULT '' CHECK (bank_details IN ('', 'Yes', 'No')),  -- EFT/wire: do we have their bank details
  bank_details_where TEXT NOT NULL DEFAULT '',      -- where the bank details are kept (never the account numbers themselves)
  status TEXT NOT NULL DEFAULT 'Unpaid' CHECK (status IN ('Unpaid', 'Paid', 'Void')),
  paid_date TEXT NOT NULL DEFAULT '',
  comments TEXT NOT NULL DEFAULT '',
  entered_by TEXT REFERENCES members(id),           -- the person who input it
  updated_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX property_payables_status ON property_payables (status, invoice_date);
CREATE INDEX property_payables_contact ON property_payables (contact_id);
CREATE INDEX property_payables_property ON property_payables (property_id);

CREATE TABLE property_payable_files (
  id TEXT PRIMARY KEY,
  payable_id TEXT NOT NULL REFERENCES property_payables(id),
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  uploaded_by TEXT REFERENCES members(id),
  uploaded_at TEXT NOT NULL
);
CREATE INDEX property_payable_files_payable ON property_payable_files (payable_id);

-- How each vendor takes payment, kept with the contact so the next bill fills it in.
CREATE TABLE property_vendor_payment (
  contact_id TEXT PRIMARY KEY REFERENCES div_contacts(id),
  pay_method TEXT NOT NULL DEFAULT '',
  card_how TEXT NOT NULL DEFAULT '',
  card_fee_pct REAL,
  etransfer_email TEXT NOT NULL DEFAULT '',
  bank_details TEXT NOT NULL DEFAULT '',
  bank_details_where TEXT NOT NULL DEFAULT '',
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL
);
