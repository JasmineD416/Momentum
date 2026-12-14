# Momentum

## House rules for lists

**Every list starts with a No. column, numbered 1, 2, 3 … down the rows as they are shown, and record lists are in alphabetical order.** Jasmine asked for the No. column on Dec 13, 2026, and on Dec 14, 2026 for alphabetical lists numbered 1, 2, 3 in the order shown (stored numbers made the No. column look out of order).

- `DataTable` (src/web/ui.tsx) **always** draws No. first and counts the rows as shown. Searching or filtering renumbers from 1.
- **Record lists** (things staff add and track: contacts, clients, PNCs, the file chart, tasks, mailings, properties …) pass `sort={row => row.name}` (the field people know the record by) and are listed alphabetically, ignoring case, with numbers in names in natural order. Blank names go last.
- **Logs and date lists** (calls, faxes, expenses, claims, imports, monthly reports, the daily task tracker) and **lists inside another record** (a campaign's tasks, a fax's attempts) keep the order they arrive in, usually by date. Leave `sort` out.
- `no={false}` only where a page draws its own No. column (Accounts payable, whose number opens the bill).
- A hand-built `<table>` must add the No. column itself (`<th className="num">No.</th>` and `<td className="num"><strong className="rowno">{i + 1}</strong></td>`), counting rows as shown.
- Many tables still have a stored `number` (or `list_no`) column with an insert trigger (migrations 0039–0041). It is no longer shown; don't add one to new tables.
