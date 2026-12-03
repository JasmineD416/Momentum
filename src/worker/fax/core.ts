import { createHash } from 'node:crypto';
import type { Env, Member } from '../env';
import { hasFirm, isAdmin } from '../policy';
import { fail, nowIso } from '../util';

/**
 * Fax Centre basics: settings, who may do what, fax number handling, Toronto time and the tamper-evident audit trail.
 * Everything is scoped by organization (`org`) so another entity can get its own number and staff later.
 */
export const ORG = 'jdco';

/* ---------------- Settings (editable by management in Fax Centre › Settings) ---------------- */
export type FaxSettings = {
  faxNumber: string;              // E.164; the number every authorized employee sends from
  senderName: string;             // caller ID name shown to receiving machines that display it
  firmName: string;
  address: string;
  phone: string;
  website: string;
  confidentiality: string;
  managementEmails: string[];
  intakeEmails: string[];
  intakeMemberIds: string[];      // intake/admin staff: see every fax, assign and file
  notifyFromEmail: string;        // must be verified in Amazon SES
  notifyFromName: string;
  unassignedReminderHours: number; // 0 = off
  dailyReport: boolean;
  dailyReportHour: number;        // Toronto time
  monthlyReport: boolean;
  maxAutoRetries: number;         // additional attempts after the first
  retryBusyMinutes: number;
  retryNoAnswerMinutes: number;
  retryNetworkMinutes: number;
  statusCheckMinutes: number;     // ask the carrier about a fax with no result after this long; Unknown after twice this
  boxFolderName: string;          // the correspondence subfolder inside each matter's Box folder
  retentionYears: number;
  costPerPageUsd: number;
  numberMonthlyUsd: number;
  spendAlertsUsd: number[];
};

export const DEFAULT_SETTINGS: FaxSettings = {
  faxNumber: '',
  senderName: 'JD&Co Law Firm',
  firmName: 'Jasmine Daya & Co.',
  address: '370 King Street West, Suite 805, Toronto, Ontario',
  phone: '416-967-9100',
  website: 'jasminedayalaw.com',
  confidentiality: 'This facsimile and any accompanying documents are intended solely for the designated recipient and may contain confidential and legally privileged information. If received in error, notify our office immediately and securely destroy the documents. Unauthorized use, disclosure or distribution is prohibited.',
  managementEmails: ['jasmine@jdlawyers.ca'],
  intakeEmails: [],
  intakeMemberIds: [],
  notifyFromEmail: '',
  notifyFromName: 'Momentum Fax Centre',
  unassignedReminderHours: 4,
  dailyReport: true,
  dailyReportHour: 7,
  monthlyReport: true,
  maxAutoRetries: 2,
  retryBusyMinutes: 5,
  retryNoAnswerMinutes: 15,
  retryNetworkMinutes: 10,
  statusCheckMinutes: 30,
  boxFolderName: 'Correspondence',
  retentionYears: 7,
  costPerPageUsd: 0.007,
  numberMonthlyUsd: 1,
  spendAlertsUsd: [10, 25, 50],
};

export async function loadSettings(db: D1Database, org = ORG): Promise<FaxSettings & { rev: number; updatedAt: string | null }> {
  const row = await db.prepare('SELECT data, rev, updated_at FROM fax_settings WHERE org = ?').bind(org).first<{ data: string; rev: number; updated_at: string }>();
  const saved = row ? (JSON.parse(row.data) as Partial<FaxSettings>) : {};
  return { ...DEFAULT_SETTINGS, ...saved, rev: row?.rev ?? 0, updatedAt: row?.updated_at ?? null };
}

/* ---------------- Permissions ---------------- */
export type FaxRole = 'management' | 'intake' | 'staff';

/**
 * Fax Centre needs JD&Co access. Management (Jasmine and administrators) and the intake staff named in Settings see
 * every fax; other authorized staff see the faxes they sent, drafted or were assigned.
 */
export function faxRole(m: Member, s: Pick<FaxSettings, 'intakeMemberIds'>): FaxRole | null {
  if (!hasFirm(m)) return null;
  if (isAdmin(m)) return 'management';
  if (s.intakeMemberIds.includes(m.id)) return 'intake';
  return 'staff';
}
export const seesAll = (r: FaxRole | null) => r === 'management' || r === 'intake';

export type FaxRow = Record<string, unknown> & { id: string; direction: 'in' | 'out'; status: string; sender_id: string | null; assigned_id: string | null; created_by: string | null };

export function canSeeFax(m: Member, role: FaxRole | null, f: FaxRow) {
  if (!role) return false;
  if (seesAll(role)) return f.status !== 'Draft' || f.created_by === m.id || role === 'management';
  return f.sender_id === m.id || f.assigned_id === m.id || f.created_by === m.id;
}
/** SQL for the list: the same rule as canSeeFax. Binds the member id three times. */
export const visibleWhere = (role: FaxRole) =>
  role === 'management' ? '1 = 1'
    : role === 'intake' ? "(f.status <> 'Draft' OR f.created_by = ?1)"
      : '(f.sender_id = ?1 OR f.assigned_id = ?1 OR f.created_by = ?1)';

/* ---------------- Fax numbers ---------------- */
/**
 * Normalize a fax number to E.164. North American numbers may be typed as 10 digits (416 555 0101) or with a leading 1;
 * other countries need the + and country code. Returns '' when it isn't a dialable number.
 */
export function toE164(input: string): string {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  const plus = raw.startsWith('+') || raw.startsWith('00');
  let d = raw.replace(/\D/g, '');
  if (raw.startsWith('00')) d = d.slice(2);
  if (!plus) {
    if (d.length === 10) d = '1' + d;
    if (!(d.length === 11 && d.startsWith('1'))) return '';
  }
  if (d.startsWith('1')) {
    // NANP: area code and exchange can't start with 0 or 1.
    if (d.length !== 11 || /^[01]/.test(d.slice(1, 2)) || /^[01]/.test(d.slice(4, 5))) return '';
  } else if (d.length < 8 || d.length > 15 || d.startsWith('0')) return '';
  return '+' + d;
}
/** +14165550101 → 416-555-0101; other countries keep the international form. */
export function displayNumber(e164: string | null | undefined): string {
  const s = String(e164 ?? '');
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(s);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : s;
}

export const refLabel = (n: number | null | undefined) => String(n ?? 0).padStart(6, '0');

/* ---------------- Toronto time ---------------- */
const TZ = 'America/Toronto';
/** Stored times are UTC; people see Toronto time, daylight saving included. */
/** e.g. "Dec 3, 2026, 2:15 p.m. EST" */
export const torontoDateTime = (iso: string | null | undefined) => {
  if (!iso) return '';
  const d = new Date(iso);
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'short' }).formatToParts(d).find(p => p.type === 'timeZoneName')?.value ?? '';
  return `${new Intl.DateTimeFormat('en-CA', { timeZone: TZ, dateStyle: 'medium', timeStyle: 'short' }).format(d)} ${zone}`.trim();
};
export const torontoDate = (d: Date | string = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(typeof d === 'string' ? new Date(d) : d);
export const torontoHour = (d: Date = new Date()) => Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(d));

/* ---------------- Audit trail ---------------- */
const sha256Hex = async (s: string | Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', typeof s === 'string' ? new TextEncoder().encode(s) : s)), b => b.toString(16).padStart(2, '0')).join('');
export { sha256Hex };

const auditLine = (r: { at: string; actor_id: string | null; fax_id: string | null; action: string; detail: string; prev_hash: string }) =>
  [r.prev_hash, r.at, r.actor_id ?? '', r.fax_id ?? '', r.action, r.detail].join('|');

/**
 * Append to the fax audit log. Each entry's hash covers the previous entry's hash, so changing or removing any entry
 * breaks the chain (and the table refuses updates and deletes outright). Never put document contents here.
 */
export async function faxAudit(env: Env, actorId: string | null, faxId: string | null, action: string, detail = '') {
  const db = env.DB;
  const at = nowIso();
  const clean = detail.replace(/\s+/g, ' ').slice(0, 500);
  // The read of the last hash and the insert run back to back with no await between them, so entries can't interleave.
  const hashOf = (prev: string) => sha256HexSync(auditLine({ at, actor_id: actorId, fax_id: faxId, action, detail: clean, prev_hash: prev }));
  const prev = db.prepare('SELECT hash FROM fax_audit_logs WHERE org = ? ORDER BY seq DESC LIMIT 1').bind(ORG).firstSync<string>('hash') ?? 'genesis';
  db.prepare('INSERT INTO fax_audit_logs (org, at, actor_id, fax_id, action, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(ORG, at, actorId, faxId, action, clean, prev, hashOf(prev)).exec();
}

const sha256HexSync = (s: string) => createHash('sha256').update(s).digest('hex');

/** Recompute the chain. Returns the first broken entry, if any. */
export async function verifyAuditChain(db: D1Database) {
  const { results } = await db.prepare('SELECT * FROM fax_audit_logs WHERE org = ? ORDER BY seq').bind(ORG).all<{ seq: number; at: string; actor_id: string | null; fax_id: string | null; action: string; detail: string; prev_hash: string; hash: string }>();
  let prev = 'genesis';
  for (const r of results) {
    if (r.prev_hash !== prev || sha256HexSync(auditLine(r)) !== r.hash) return { ok: false, entries: results.length, brokenAt: r.seq };
    prev = r.hash;
  }
  return { ok: true, entries: results.length, brokenAt: null };
}

export function requireFaxRole(m: Member, s: FaxSettings, need: FaxRole[] = ['management', 'intake', 'staff']) {
  const role = faxRole(m, s);
  if (!role) fail(403, 'Fax Centre needs JD&Co access.');
  if (!need.includes(role!)) fail(403, role === 'staff' ? 'This is for management and intake staff.' : 'This is for management.');
  return role!;
}
