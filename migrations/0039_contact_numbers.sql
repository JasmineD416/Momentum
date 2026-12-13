-- Contact numbers ("No."): each division's contacts are numbered 1, 2, 3 … in the order they were added.
-- Shown as the first column of the JD (EA Access) contacts chart. Numbers stay with the contact when the list is sorted or searched.
ALTER TABLE div_contacts ADD COLUMN number INTEGER;

UPDATE div_contacts SET number = (
  SELECT n FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY division ORDER BY created_at, id) AS n FROM div_contacts) x WHERE x.id = div_contacts.id
);

CREATE UNIQUE INDEX div_contacts_number ON div_contacts (division, number);

-- Every new contact (added by hand or imported) gets the next number in its division.
CREATE TRIGGER div_contacts_number_added AFTER INSERT ON div_contacts WHEN NEW.number IS NULL BEGIN
  UPDATE div_contacts SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM div_contacts WHERE division = NEW.division) WHERE id = NEW.id;
END;
