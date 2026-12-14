import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { requireOwner } from '../policy';
import { audit, fail } from '../util';

/**
 * Permanent delete, for Jasmine only. Everyone else archives.
 *
 * One record is deleted together with the records that can't exist without it (a client's files, a book's editions…).
 * Records that merely point at it keep existing and lose the link (a call that mentioned the client, a fax filed to a matter).
 * The rule comes straight from the database's own links: a required link means "part of", an optional link means "related to".
 * Jasmine sees the full list first (GET …/preview) and the whole delete runs in one transaction.
 */

type Scope = 'general' | 'firm' | 'properties' | 'personal' | 'ea';
type Kind = { table: string; noun: string; label: string; scope: Scope | string };

/** Record types that can be deleted, with the SQL that names one row and the activity-log scope it's recorded under. */
export const RECORD_KINDS: Record<string, Kind> = {
  // Team
  announcement: { table: 'announcements', noun: 'announcement', label: 'title', scope: 'general' },
  task: { table: 'tasks', noun: 'task', label: 'title', scope: 'general' },
  'personal-task': { table: 'personal_tasks', noun: 'task', label: 'title', scope: 'general' },
  'calendar-entry': { table: 'calendar_entries', noun: 'calendar entry', label: 'title', scope: 'general' },
  'eod-report': { table: 'staff_reports', noun: 'EOD report', label: "(SELECT name FROM members WHERE id = member_id) || ', ' || period_start", scope: 'general' },
  'team-doc': { table: 'team_docs', noun: 'document', label: "coalesce(nullif(title, ''), file_name)", scope: 'general' },
  'folder-item': { table: 'folder_items', noun: 'document', label: 'title', scope: 'general' },
  claim: { table: 'team_expenses', noun: 'expense claim', label: "coalesce(nullif(description, ''), company)", scope: "CASE division WHEN 'jdco' THEN 'firm' WHEN 'properties' THEN 'properties' WHEN 'personal' THEN 'personal' WHEN 'ea' THEN 'ea' ELSE 'general' END" },
  reminder: { table: 'reminders', noun: 'reminder', label: 'title', scope: "CASE scope WHEN 'firm' THEN 'firm' ELSE 'general' END" },
  // Phone (faxes and fax contacts have their own Jasmine-only delete in the Fax Centre, which respects legal hold)
  call: { table: 'calls', noun: 'call', label: "coalesce(nullif(caller_name, ''), from_number)", scope: 'firm' },
  // Contacts in every division
  contact: { table: 'div_contacts', noun: 'contact', label: 'name', scope: "CASE division WHEN 'jdco' THEN 'firm' WHEN 'properties' THEN 'properties' WHEN 'personal' THEN 'personal' WHEN 'ea' THEN 'ea' ELSE 'general' END" },
  // JD Law
  client: { table: 'clients', noun: 'client', label: "last_name || ', ' || first_name", scope: 'firm' },
  matter: { table: 'matters', noun: 'file', label: 'file_number', scope: 'firm' },
  pnc: { table: 'pncs', noun: 'PNC', label: 'name', scope: 'firm' },
  message: { table: 'message_log', noun: 'message', label: 'from_name', scope: 'firm' },
  'jd-settlement': { table: 'jd_settlements', noun: 'settlement record', label: 'client_matter', scope: 'firm' },
  'file-chart': { table: 'file_chart', noun: 'file chart row', label: "coalesce(nullif(file_number, ''), client_matter)", scope: 'firm' },
  counsel: { table: 'counsel', noun: 'lawyer', label: 'name', scope: 'firm' },
  'intake-link': { table: 'intake_links', noun: 'web intake link', label: 'name', scope: 'firm' },
  expense: { table: 'expenses', noun: 'expense', label: "coalesce(nullif(description, ''), provider)", scope: "CASE scope WHEN 'firm' THEN 'firm' ELSE 'general' END" },
  // Marketing
  'mk-contact': { table: 'mk_contacts', noun: 'contact', label: 'name', scope: 'general' },
  company: { table: 'mk_companies', noun: 'company', label: 'name', scope: 'general' },
  opportunity: { table: 'mk_opportunities', noun: 'opportunity', label: 'title', scope: 'general' },
  campaign: { table: 'campaigns', noun: 'campaign', label: 'name', scope: 'general' },
  program: { table: 'programs', noun: 'program', label: "coalesce(nullif(provider, ''), purpose)", scope: 'general' },
  subscriber: { table: 'subscribers', noun: 'subscriber', label: 'email', scope: 'general' },
  mailing: { table: 'mailings', noun: 'mailing', label: 'name', scope: 'general' },
  brand: { table: 'mc_brands', noun: 'brand', label: 'name', scope: 'general' },
  'mc-task': { table: 'mc_tasks', noun: 'task', label: 'title', scope: 'general' },
  'mc-content': { table: 'mc_content', noun: 'content item', label: 'title', scope: 'general' },
  'mc-deliverable': { table: 'mc_deliverables', noun: 'deliverable', label: "coalesce((SELECT title FROM mc_content WHERE id = content_id), id)", scope: 'general' },
  'mc-asset': { table: 'mc_assets', noun: 'asset', label: 'title', scope: 'general' },
  'mc-channel': { table: 'mc_channels', noun: 'channel', label: 'account_name', scope: 'general' },
  'mc-incident': { table: 'mc_incidents', noun: 'incident', label: 'title', scope: 'general' },
  'mc-objective': { table: 'mc_objectives', noun: 'objective', label: 'metric', scope: 'general' },
  'mc-report': { table: 'mc_reports', noun: 'report', label: 'period', scope: 'general' },
  // Accounting and Properties
  corporation: { table: 'corporations', noun: 'corporation', label: 'name', scope: 'general' },
  'tax-filing': { table: 'tax_filings', noun: 'tax filing', label: "form || ' ' || year_end", scope: 'general' },
  property: { table: 'properties', noun: 'property', label: 'name', scope: 'properties' },
  tenant: { table: 'property_tenants', noun: 'tenant', label: 'name', scope: 'properties' },
  'property-provider': { table: 'property_providers', noun: 'provider', label: 'name', scope: 'properties' },
  // JD Publishing
  series: { table: 'pub_series', noun: 'series', label: 'name', scope: 'general' },
  book: { table: 'pub_books', noun: 'book', label: 'title', scope: 'general' },
  edition: { table: 'pub_editions', noun: 'edition', label: 'code', scope: 'general' },
  'pub-file': { table: 'pub_files', noun: 'file', label: "coalesce(nullif(file_name, ''), link)", scope: 'general' },
  'pub-feedback': { table: 'pub_feedback', noun: 'feedback message', label: 'substr(body, 1, 80)', scope: 'general' },
};

/** Plain names for what else goes, shown before Jasmine confirms. Anything not listed shows its table name. */
const TABLE_NAMES: Record<string, string> = {
  announcement_reads: 'read receipts', attempts: 'contact attempts', call_legs: 'call legs', call_recordings: 'call recordings', calls: 'calls', outbound_calls: 'outgoing calls',
  chat_files: 'chat files', checklist: 'checklist items', clients: 'clients', contact_properties: 'property links', corporation_history: 'history entries',
  expenses: 'expenses', fax_assignments: 'fax assignments', fax_documents: 'fax documents', fax_events: 'fax events', fax_notifications: 'fax notifications',
  fax_records: 'faxes', fax_transmissions: 'fax transmissions', mailing_recipients: 'mailing recipients', mailings: 'mailings', matters: 'files (matters)',
  mc_asset_brands: 'asset brand links', mc_asset_versions: 'asset versions', mc_assets: 'assets', mc_brand_channels: 'brand channel links', mc_brand_links: 'brand links',
  mc_brands: 'brands', mc_campaign_brands: 'campaign brand links', mc_content: 'content items', mc_deliverables: 'deliverables', mc_launches: 'launch checklists',
  mc_not_applicable: 'not-applicable marks', mc_specialist: 'specialist records', mc_task_deps: 'task dependencies', mc_tasks: 'tasks', mc_versions: 'deliverable versions',
  mk_activities: 'activities', mk_contacts: 'contacts', mk_opportunities: 'opportunities', pnc_follow_ups: 'follow-ups', pnc_status_history: 'status history entries',
  pncs: 'PNCs', jd_settlements: 'JD Law settlement records', jd_settlement_expenses: 'settlement expenses', jd_settlement_payments: 'settlement payments', property_providers: 'providers', property_payables: 'Accounts Payable bills', property_payable_files: 'invoice files', property_vendor_payment: 'vendor payment details', property_tenants: 'tenants', pub_approvals: 'approvals', pub_books: 'books',
  pub_activity: 'Publishing Studio activity', pub_checklist: 'checklist items', pub_editions: 'editions', pub_feedback: 'feedback messages', pub_feedback_history: 'earlier wordings', pub_files: 'files and versions',
  pub_formats: 'formats', pub_notices: 'notices', pub_versions: 'book versions', staff_report_comments: 'comments', staff_report_reads: 'read receipts',
  subscribers: 'subscribers', subscriptions: 'subscriptions', email_directory_members: 'directory memberships', email_subscriber_tags: 'tags on contacts',
  email_assets: 'email images', email_forms: 'sign-up forms', email_pending_optins: 'sign-ups awaiting confirmation', email_segments: 'segments', email_templates: 'email templates',
  email_automations: 'email automations', email_automation_runs: 'people in automations', email_automation_mailings: 'automation emails', email_automation_versions: 'automation versions', email_replies: 'email replies', task_assignees: 'assignees', task_feedback: 'feedback messages', tasks: 'tasks',
  tax_filings: 'tax filings', team_expense_files: 'receipts', team_docs: 'documents',
};

/** Optional links that still mean "part of": a reply goes with its message, a client expense with its file. */
const ALWAYS_WITH_PARENT = new Set(['pub_feedback.parent_id', 'expenses.matter_id']);
/** Never touched: people are removed in People and access, and the activity log is the record of the delete itself. */
const NEVER = new Set(['members', 'audit', 'd1_migrations']);
const LIMIT = 20000;

type Ref = { table: string; col: string; to: string; nullable: boolean };
type Plan = { deletes: { table: string; rowids: number[] }[]; unlinks: { table: string; col: string; values: unknown[]; count: number }[]; seen: Map<string, Set<number>>; rows: number };

let refCache: Map<string, Ref[]> | null = null;
/** Every link in the database, keyed by the table it points at. Read once; migrations only run at start-up. */
async function refsTo(db: D1Database, table: string) {
  if (!refCache) {
    refCache = new Map();
    const { results: tables } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all<{ name: string }>();
    for (const { name } of tables) {
      if (NEVER.has(name)) continue;
      const { results: cols } = await db.prepare(`PRAGMA table_info("${name}")`).all<{ name: string; notnull: number }>();
      const { results: fks } = await db.prepare(`PRAGMA foreign_key_list("${name}")`).all<{ table: string; from: string; to: string | null }>();
      for (const f of fks) {
        const list = refCache.get(f.table) ?? [];
        list.push({ table: name, col: f.from, to: f.to || 'id', nullable: !cols.find(c => c.name === f.from)?.notnull });
        refCache.set(f.table, list);
      }
    }
  }
  return refCache.get(table) ?? [];
}

let lockCache: Set<string> | null = null;
/** Tables whose rows the database refuses to delete. */
async function lockedTables(db: D1Database) {
  if (!lockCache) {
    const { results } = await db.prepare("SELECT tbl_name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%BEFORE DELETE%' AND sql LIKE '%RAISE(ABORT%'").all<{ tbl_name: string }>();
    lockCache = new Set(results.map(r => r.tbl_name));
  }
  return lockCache;
}

/** SQL: the settlement record s has amounts, notes, expenses or payments entered. */
export const SETTLEMENT_HAS_DATA = `(s.gross_cents IS NOT NULL OR s.fees_cents IS NOT NULL OR s.disbursements_cents IS NOT NULL OR s.hst_cents IS NOT NULL OR s.ohip_cents IS NOT NULL
  OR s.referral_fee_cents IS NOT NULL OR s.notes <> '' OR EXISTS (SELECT 1 FROM jd_settlement_expenses e WHERE e.settlement_id = s.id)
  OR EXISTS (SELECT 1 FROM jd_settlement_payments p WHERE p.settlement_id = s.id))`;
const chunks = <T,>(xs: T[], n = 400) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const marks = (n: number) => Array(n).fill('?').join(', ');

/** Collect rows of `table` where `col` is one of `values`, then everything that depends on them (children before parents). */
async function collect(db: D1Database, table: string, col: string, values: unknown[], plan: Plan) {
  const seen = plan.seen.get(table) ?? new Set<number>();
  plan.seen.set(table, seen);
  const rows: Record<string, unknown>[] = [];
  for (const part of chunks(values)) {
    const { results } = await db.prepare(`SELECT rowid AS __rowid, * FROM "${table}" WHERE "${col}" IN (${marks(part.length)})`).bind(...(part as never[])).all<Record<string, unknown>>();
    rows.push(...results.filter(r => !seen.has(Number(r.__rowid))));
  }
  if (!rows.length) return;
  if (table === 'fax_records') fail(409, 'This would also delete fax records. Delete those in the Fax Centre first, where legal holds are checked.');
  // Locked logs (the studio's activity log, the fax audit log) can't lose entries, so a record they point at stays.
  if ((await lockedTables(db)).has(table)) fail(409, `This can’t be permanently deleted: it has entries in a locked activity log (${TABLE_NAMES[table] ?? table.replace(/_/g, ' ')}), which can’t be removed. Archive it instead.`);
  for (const r of rows) seen.add(Number(r.__rowid));
  plan.rows += rows.length;
  if (plan.rows > LIMIT) fail(400, `This would delete more than ${LIMIT.toLocaleString()} records at once. Delete the larger parts first.`);
  for (const ref of await refsTo(db, table)) {
    const vals = [...new Set(rows.map(r => r[ref.to]).filter(v => v !== null && v !== undefined))];
    if (!vals.length) continue;
    // A settlement or referral-fee record in Accounting can't lose its file or PNC: delete it with them when it's still empty,
    // otherwise stop so the money recorded there isn't orphaned.
    if (ref.table === 'jd_settlements') {
      for (const part of chunks(vals)) {
        const used = await db.prepare(`SELECT COUNT(*) AS n FROM jd_settlements s WHERE s."${ref.col}" IN (${marks(part.length)}) AND ${SETTLEMENT_HAS_DATA}`).bind(...(part as never[])).first<{ n: number }>();
        if (used?.n) fail(409, 'This has a record in Accounting › JD Law settlements with amounts or payments entered. Remove that record first.');
      }
      await collect(db, ref.table, ref.col, vals, plan);
      continue;
    }
    if (ref.nullable && !ALWAYS_WITH_PARENT.has(`${ref.table}.${ref.col}`)) {
      let count = 0;
      for (const part of chunks(vals)) count += Number((await db.prepare(`SELECT COUNT(*) AS n FROM "${ref.table}" WHERE "${ref.col}" IN (${marks(part.length)})`).bind(...(part as never[])).first<{ n: number }>())?.n ?? 0);
      if (count) plan.unlinks.push({ table: ref.table, col: ref.col, values: vals, count });
    } else {
      await collect(db, ref.table, ref.col, vals, plan);
    }
  }
  plan.deletes.push({ table, rowids: rows.map(r => Number(r.__rowid)) });
}

async function load(db: D1Database, type: string, id: string) {
  const k = RECORD_KINDS[type];
  if (!k) fail(404, 'That kind of record can’t be deleted here.');
  const keyCol = k!.table === 'mc_launches' ? 'brand_id' : 'id';
  const row = await db.prepare(`SELECT ${k!.label} AS label, ${k!.scope.startsWith('CASE') ? k!.scope : `'${k!.scope}'`} AS scope FROM "${k!.table}" WHERE "${keyCol}" = ?`).bind(id).first<{ label: string | null; scope: Scope }>();
  if (!row) fail(404, `That ${k!.noun} no longer exists.`);
  const plan: Plan = { deletes: [], unlinks: [], seen: new Map(), rows: 0 };
  await collect(db, k!.table, keyCol, [id], plan);
  return { k: k!, row: row!, plan };
}

/** What deleting would remove and unlink, in plain words. */
function summary(table: string, plan: Plan) {
  const name = (t: string) => TABLE_NAMES[t] ?? t.replace(/_/g, ' ');
  const removed = new Map<string, number>();
  for (const d of plan.deletes) removed.set(d.table, (removed.get(d.table) ?? 0) + d.rowids.length);
  removed.set(table, (removed.get(table) ?? 1) - 1);
  const unlinked = new Map<string, number>();
  for (const u of plan.unlinks) unlinked.set(u.table, (unlinked.get(u.table) ?? 0) + u.count);
  return {
    alsoDeleted: [...removed].filter(([, n]) => n > 0).map(([t, n]) => ({ what: name(t), count: n })),
    unlinked: [...unlinked].filter(([t, n]) => n > 0 && !removed.has(t)).map(([t, n]) => ({ what: name(t), count: n })),
  };
}


export const records = new Hono<AppEnv>();

records.get('/:type/:id/preview', async c => {
  requireOwner(c);
  const { k, row, plan } = await load(c.env.DB, c.req.param('type'), c.req.param('id'));
  return c.json({ noun: k.noun, label: row.label ?? '', ...summary(k.table, plan) });
});

records.delete('/:type/:id', async c => {
  requireOwner(c);
  const db = c.env.DB;
  const { k, row, plan } = await load(db, c.req.param('type'), c.req.param('id'));
  const stmts = [
    ...plan.unlinks.flatMap(u => chunks(u.values).map(part => db.prepare(`UPDATE "${u.table}" SET "${u.col}" = NULL WHERE "${u.col}" IN (${marks(part.length)})`).bind(...(part as never[])))),
    ...plan.deletes.flatMap(d => chunks(d.rowids).map(part => db.prepare(`DELETE FROM "${d.table}" WHERE rowid IN (${marks(part.length)})`).bind(...part))),
  ];
  await db.batch(stmts);
  await audit(c, `Deleted ${k.noun}`, row.label ?? '', row.scope);
  return c.json({ ok: true });
});
