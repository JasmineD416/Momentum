# Momentum

## House rules for lists

**Every list starts with a No. column.** Jasmine asked for this on Dec 13, 2026: it makes lists easier to work with and shows where things stand.

- The number is **stored** on the row, not the row's position on screen. Rows are numbered 1, 2, 3 … in the order they're added, and the number never changes when the list is sorted, filtered, searched or edited.
- For a new table: add an `number INTEGER` column, a unique index on it (with the scope column if the list is per person, division or organization), and an `AFTER INSERT … WHEN NEW.number IS NULL` trigger that sets `MAX(number) + 1`. The trigger covers hand entry and imports alike. See `migrations/0039_contact_numbers.sql` and `migrations/0040_list_numbers.sql`, and backfill existing rows with `ROW_NUMBER() OVER (… ORDER BY created_at, id)`.
- In the page, pass `no={row => row.number}` to `DataTable` (src/web/ui.tsx). It draws the No. column first and makes "12" or "No. 12" findable in the search box. Don't hand-roll a No. column.
- Keep each list's existing sort order unless asked; JD (EA Access) contacts are listed in No. order.
