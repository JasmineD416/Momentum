-- Corporations: where each is incorporated, and any licence to carry on business under another name.
ALTER TABLE corporations ADD COLUMN jurisdiction TEXT NOT NULL DEFAULT '';   -- province/territory or state code, e.g. ON, DE
ALTER TABLE corporations ADD COLUMN licence_name TEXT NOT NULL DEFAULT '';   -- the other name the licence lets it carry on business under
ALTER TABLE corporations ADD COLUMN licence_expiry TEXT NOT NULL DEFAULT ''; -- YYYY-MM-DD

-- Properties: the municipality that taxes it and its assessment roll number.
ALTER TABLE properties ADD COLUMN tax_municipality TEXT NOT NULL DEFAULT '';
ALTER TABLE properties ADD COLUMN roll_number TEXT NOT NULL DEFAULT '';
