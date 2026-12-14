-- Contacts – JD Personal (the main JD (EA Access) contacts) keep a street address as well as the city.
ALTER TABLE div_contacts ADD COLUMN address TEXT NOT NULL DEFAULT '';
