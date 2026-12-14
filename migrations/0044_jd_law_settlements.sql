-- Accounting › JD Law settlements, from 2026.
--   kind 'settlement': a File chart file marked Settled. Gross settlement, legal fees, disbursements, HST, OHIP and named other
--                      expenses; Momentum works out the net payment to the client.
--   kind 'referral':   a PNC referred to another lawyer, where JD Law expects a referral fee (fee and HST).
-- Each has the payments received: who sent it, how much, how (Cheque, EFT/Wire, E-transfer) and when. A case can have
-- several payors when cheques are split or several parties pay.
CREATE TABLE jd_settlements (
  id TEXT PRIMARY KEY,
  number INTEGER,                                   -- No. (house rule), in the order added
  kind TEXT NOT NULL CHECK (kind IN ('settlement', 'referral')),
  file_chart_id TEXT UNIQUE REFERENCES file_chart(id),
  pnc_id TEXT UNIQUE REFERENCES pncs(id),
  client_matter TEXT NOT NULL,
  file_number TEXT NOT NULL DEFAULT '',
  settled_on TEXT NOT NULL,                         -- settlement date, or the referral date for referrals (Toronto)
  referred_to TEXT NOT NULL DEFAULT '',             -- referrals: the receiving lawyer and firm
  currency TEXT NOT NULL DEFAULT 'CAD' CHECK (currency IN ('CAD', 'USD')),
  gross_cents INTEGER,
  fees_cents INTEGER,                               -- settlements: JD Law's legal fees
  disbursements_cents INTEGER,
  hst_cents INTEGER,
  ohip_cents INTEGER,
  referral_fee_cents INTEGER,                       -- referrals: the fee JD Law expects
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  CHECK ((kind = 'settlement' AND file_chart_id IS NOT NULL) OR (kind = 'referral' AND pnc_id IS NOT NULL))
);
CREATE INDEX jd_settlements_year ON jd_settlements (kind, settled_on);
CREATE UNIQUE INDEX jd_settlements_number ON jd_settlements (number);
CREATE TRIGGER jd_settlements_number_added AFTER INSERT ON jd_settlements WHEN NEW.number IS NULL BEGIN
  UPDATE jd_settlements SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM jd_settlements) WHERE rowid = NEW.rowid;
END;

-- Other expenses taken from a settlement, each with a name ("Medical records", "Expert report" …).
CREATE TABLE jd_settlement_expenses (
  id TEXT PRIMARY KEY,
  settlement_id TEXT NOT NULL REFERENCES jd_settlements(id) ON DELETE CASCADE,
  sort INTEGER NOT NULL DEFAULT 0,
  label TEXT NOT NULL,
  amount_cents INTEGER NOT NULL
);
CREATE INDEX jd_settlement_expenses_settlement ON jd_settlement_expenses (settlement_id, sort);

-- Payments received for a settlement or referral fee.
CREATE TABLE jd_settlement_payments (
  id TEXT PRIMARY KEY,
  settlement_id TEXT NOT NULL REFERENCES jd_settlements(id) ON DELETE CASCADE,
  sort INTEGER NOT NULL DEFAULT 0,
  payor TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('Cheque', 'EFT/Wire', 'E-transfer')),
  received_on TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL DEFAULT ''                -- cheque number, wire or e-transfer reference
);
CREATE INDEX jd_settlement_payments_settlement ON jd_settlement_payments (settlement_id, sort);
