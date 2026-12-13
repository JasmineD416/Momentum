-- No. for more lists (contacts got theirs in 0039). Each row is numbered 1, 2, 3 … in the order it was added,
-- and the number stays with it when the list is sorted, searched or edited. New rows get the next number.
--   Task trackers ............ per person (each tracker runs 1, 2, 3 …)
--   Client directory ......... one sequence
--   Lawyer directory ......... one sequence
--   Marketing contacts ....... one sequence
--   Fax Centre contacts ...... per organization

ALTER TABLE personal_tasks ADD COLUMN number INTEGER;
UPDATE personal_tasks SET number = (SELECT n FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY member_id ORDER BY created_at, id) AS n FROM personal_tasks) x WHERE x.id = personal_tasks.id);
CREATE UNIQUE INDEX personal_tasks_number ON personal_tasks (member_id, number);
CREATE TRIGGER personal_tasks_number_added AFTER INSERT ON personal_tasks WHEN NEW.number IS NULL BEGIN
  UPDATE personal_tasks SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM personal_tasks WHERE member_id = NEW.member_id) WHERE id = NEW.id;
END;

ALTER TABLE clients ADD COLUMN number INTEGER;
UPDATE clients SET number = (SELECT n FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS n FROM clients) x WHERE x.id = clients.id);
CREATE UNIQUE INDEX clients_number ON clients (number);
CREATE TRIGGER clients_number_added AFTER INSERT ON clients WHEN NEW.number IS NULL BEGIN
  UPDATE clients SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM clients) WHERE id = NEW.id;
END;

ALTER TABLE counsel ADD COLUMN number INTEGER;
UPDATE counsel SET number = (SELECT n FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS n FROM counsel) x WHERE x.id = counsel.id);
CREATE UNIQUE INDEX counsel_number ON counsel (number);
CREATE TRIGGER counsel_number_added AFTER INSERT ON counsel WHEN NEW.number IS NULL BEGIN
  UPDATE counsel SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM counsel) WHERE id = NEW.id;
END;

ALTER TABLE mk_contacts ADD COLUMN number INTEGER;
UPDATE mk_contacts SET number = (SELECT n FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS n FROM mk_contacts) x WHERE x.id = mk_contacts.id);
CREATE UNIQUE INDEX mk_contacts_number ON mk_contacts (number);
CREATE TRIGGER mk_contacts_number_added AFTER INSERT ON mk_contacts WHEN NEW.number IS NULL BEGIN
  UPDATE mk_contacts SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mk_contacts) WHERE id = NEW.id;
END;

ALTER TABLE fax_contacts ADD COLUMN number INTEGER;
UPDATE fax_contacts SET number = (SELECT n FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY org ORDER BY created_at, id) AS n FROM fax_contacts) x WHERE x.id = fax_contacts.id);
CREATE UNIQUE INDEX fax_contacts_number ON fax_contacts (org, number);
CREATE TRIGGER fax_contacts_number_added AFTER INSERT ON fax_contacts WHEN NEW.number IS NULL BEGIN
  UPDATE fax_contacts SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM fax_contacts WHERE org = NEW.org) WHERE id = NEW.id;
END;
