-- Fun extras and removing people.
-- code_name: a nickname each person chooses, shown instead of their name in the staff directory and in messages.
-- star_sign: picks which daily horoscope the Overview shows them.
-- removed_at: set when an administrator removes someone from the team (access off, hidden from People and pickers).
ALTER TABLE members ADD COLUMN code_name TEXT NOT NULL DEFAULT '';
ALTER TABLE members ADD COLUMN star_sign TEXT NOT NULL DEFAULT '';
ALTER TABLE members ADD COLUMN removed_at TEXT;
CREATE UNIQUE INDEX members_code_name ON members (lower(code_name)) WHERE code_name <> '';
