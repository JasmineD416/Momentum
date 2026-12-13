# Momentum

## House rules for lists

**Every list starts with a No. column.** Jasmine asked for this on Dec 13, 2026: it makes lists easier to work with and shows where things stand.

- **Record lists** (things staff add and track: contacts, clients, PNCs, faxes, tasks, mailings, properties …) show a **stored** number. Rows are numbered 1, 2, 3 … in the order they're added, and the number never changes when the list is sorted, filtered, searched or edited.
  - For a new table: add a `number INTEGER` column, a unique index on it (with the scope column if the list is per person, division, folder or organization), and an `AFTER INSERT … WHEN NEW.number IS NULL` trigger that sets `MAX(number) + 1`. The trigger covers hand entry and imports alike. Backfill existing rows with `ROW_NUMBER() OVER (… ORDER BY created_at, rowid)`. Examples: `migrations/0039_contact_numbers.sql`, `0040_list_numbers.sql`, `0041_more_list_numbers.sql`.
  - If the table already uses `number` for something else, use `list_no` (as `pub_editions` does, where `number` is the edition).
  - Make sure the list query returns it: `SELECT x.*` does; a query that names its columns must include `number`, and so must any code that rebuilds rows field by field.
- **Reports, logs and lists inside another record** (totals by brand, audit trails, a client's files, attempts) count their rows as shown: 1, 2, 3 …
- `DataTable` (src/web/ui.tsx) **always** draws No. first. Pass `no={row => row.number}` for record lists; leave `no` out to count rows as shown. `no={false}` only where a page draws its own No. column (Accounts payable, whose number opens the bill). Searching "12" or "No. 12" finds a stored number.
- A hand-built `<table>` must add the No. column itself (`<th className="num">No.</th>` and `<td className="num"><strong className="rowno">…</strong></td>`).
- Keep each list's existing sort order unless asked; JD (EA Access) contacts are listed in No. order.
