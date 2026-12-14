-- JD (EA Access) › Contacts – Kiddies: a separate contact list in the EA division, kept apart from the main EA contacts.
-- Each contact is for one or more of the children (Gabriel, Serena, Sariah, Anthony Jr., Bella, Vince), stored as a JSON list.
ALTER TABLE div_contacts ADD COLUMN list TEXT NOT NULL DEFAULT '' CHECK (list IN ('', 'kids'));
ALTER TABLE div_contacts ADD COLUMN children TEXT NOT NULL DEFAULT '[]';
CREATE INDEX div_contacts_division_list ON div_contacts (division, list);
