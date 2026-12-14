import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { requireDivision } from '../policy';
import { nyDate } from '../../shared/time';
import { SETTLEMENT_METHODS } from '../../shared/constants';
import { assertUpdated, audit, body, csvCell, fail, newId, nowIso, optDate, rev, text, toApi } from '../util';
import { SETTLEMENT_HAS_DATA } from './records';

/**
 * Accounting › JD Law settlements, from 2026. Two sheets:
 *  - Settlements: every File chart file marked Settled (dated 2026 or later) appears here on its own. Accounting enters the
 *    gross settlement, legal fees, disbursements, HST, OHIP and any named other expenses; the net payment to the client is
 *    worked out from them.
 *  - Referral fees: every PNC referred to another lawyer (2026 or later), for the referral fee and its HST.
 * Both record the payments received: payor, amount, method (Cheque, EFT/Wire, E-transfer), date and reference, as many as
 * needed when cheques are split or several parties pay. Client details, so Accounting division only.
 */
export const settlements = new Hono<AppEnv>();
settlements.use('*', async (c, next) => { requireDivision(c, 'accounting'); await next(); });

export const FIRST_YEAR = '2026';
type Row = Record<string, unknown>;
const KINDS = ['settlement', 'referral'] as const;
type Kind = (typeof KINDS)[number];

/** Bring both sheets up to date with the File chart and the PNC tracker. Empty records whose source no longer qualifies go. */
export async function syncSettlements(db: D1Database) {
  const t = nowIso(), from = `${FIRST_YEAR}-01-01`;
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO jd_settlements (id, kind, file_chart_id, client_matter, file_number, settled_on, created_at, updated_at)
      SELECT lower(hex(randomblob(16))), 'settlement', f.id, f.client_matter, f.file_number, f.outcome_date, ?1, ?1 FROM file_chart f
      WHERE f.outcome = 'Settled' AND f.outcome_date >= ?2 AND NOT EXISTS (SELECT 1 FROM jd_settlements s WHERE s.file_chart_id = f.id)`).bind(t, from),
    db.prepare(`UPDATE jd_settlements SET client_matter = f.client_matter, file_number = f.file_number, settled_on = f.outcome_date
      FROM file_chart f WHERE f.id = jd_settlements.file_chart_id AND f.outcome = 'Settled' AND f.outcome_date >= ?1
        AND (f.client_matter <> jd_settlements.client_matter OR f.file_number <> jd_settlements.file_number OR f.outcome_date <> jd_settlements.settled_on)`).bind(from),
    db.prepare(`DELETE FROM jd_settlements AS s WHERE s.kind = 'settlement' AND NOT ${SETTLEMENT_HAS_DATA}
      AND NOT EXISTS (SELECT 1 FROM file_chart f WHERE f.id = s.file_chart_id AND f.outcome = 'Settled' AND f.outcome_date >= ?1)`).bind(from),
  ]);

  // Referrals: the referral date is the day the PNC was marked Referred (Toronto), which SQL can't convert, so this part is done here.
  const { results: pncs } = await db.prepare(`SELECT p.id, p.name, (SELECT MAX(h.at) FROM pnc_status_history h WHERE h.pnc_id = p.id AND h.to_status = 'Referred') AS referred_at,
      p.updated_at, l.name AS lawyer, l.firm, s.id AS sid, s.client_matter, s.settled_on, s.referred_to
    FROM pncs p LEFT JOIN counsel l ON l.id = json_extract(p.data, '$.receivingLawyerId') LEFT JOIN jd_settlements s ON s.pnc_id = p.id
    WHERE p.status = 'Referred'`).all<Row>();
  const stmts: D1PreparedStatement[] = [];
  for (const p of pncs) {
    const day = nyDate(new Date(String(p.referred_at || p.updated_at)));
    if (day < from) continue;
    const to = p.lawyer ? `${p.lawyer}${p.firm ? `, ${p.firm}` : ''}` : '';
    if (!p.sid) stmts.push(db.prepare(`INSERT OR IGNORE INTO jd_settlements (id, kind, pnc_id, client_matter, settled_on, referred_to, created_at, updated_at) VALUES (?, 'referral', ?, ?, ?, ?, ?, ?)`)
      .bind(newId(), p.id, p.name, day, to, t, t));
    else if (p.client_matter !== p.name || p.settled_on !== day || p.referred_to !== to)
      stmts.push(db.prepare('UPDATE jd_settlements SET client_matter = ?, settled_on = ?, referred_to = ? WHERE id = ?').bind(p.name, day, to, p.sid));
  }
  stmts.push(db.prepare(`DELETE FROM jd_settlements AS s WHERE s.kind = 'referral' AND NOT ${SETTLEMENT_HAS_DATA}
    AND NOT EXISTS (SELECT 1 FROM pncs p WHERE p.id = s.pnc_id AND p.status = 'Referred')`));
  await db.batch(stmts);
}

const sum = (xs: (number | null | undefined)[]) => xs.reduce<number>((a, b) => a + (b ?? 0), 0);

/** A sheet row with its expenses, payments and the worked-out figures. */
function shape(r: Row, expenses: Row[], payments: Row[]) {
  const n = (k: string) => (r[k] == null ? null : Number(r[k]));
  const otherCents = sum(expenses.map(e => Number(e.amount_cents)));
  const receivedCents = sum(payments.map(p => Number(p.amount_cents)));
  const gross = n('gross_cents');
  const netToClientCents = r.kind === 'settlement' && gross != null
    ? gross - sum([n('fees_cents'), n('disbursements_cents'), n('hst_cents'), n('ohip_cents')]) - otherCents : null;
  // What JD Law expects to receive: the whole settlement (paid into trust), or the referral fee plus its HST.
  const expectedCents = r.kind === 'settlement' ? gross : n('referral_fee_cents') == null ? null : sum([n('referral_fee_cents'), n('hst_cents')]);
  return {
    ...toApi<Row>(r), sourceOk: !!r.source_ok, otherCents, netToClientCents, expectedCents, receivedCents,
    outstandingCents: expectedCents == null ? null : expectedCents - receivedCents,
    expenses: expenses.map(e => ({ label: e.label, amountCents: Number(e.amount_cents) })),
    payments: payments.map(p => ({ payor: p.payor, amountCents: Number(p.amount_cents), method: p.method, receivedOn: p.received_on, reference: p.reference })),
  };
}

async function sheet(c: Context<AppEnv>, kind: Kind, year: string) {
  const db = c.env.DB;
  const { results } = await db.prepare(`SELECT s.*, CASE WHEN s.kind = 'settlement'
        THEN EXISTS (SELECT 1 FROM file_chart f WHERE f.id = s.file_chart_id AND f.outcome = 'Settled')
        ELSE EXISTS (SELECT 1 FROM pncs p WHERE p.id = s.pnc_id AND p.status = 'Referred') END AS source_ok
      FROM jd_settlements s WHERE s.kind = ? AND substr(s.settled_on, 1, 4) = ? ORDER BY s.settled_on, s.number`).bind(kind, year).all<Row>();
  const ids = results.map(r => String(r.id));
  const kids = async (table: string) => {
    if (!ids.length) return new Map<string, Row[]>();
    const { results: rows } = await db.prepare(`SELECT * FROM ${table} WHERE settlement_id IN (${ids.map(() => '?').join(',')}) ORDER BY sort`).bind(...ids).all<Row>();
    const m = new Map<string, Row[]>();
    for (const x of rows) m.set(String(x.settlement_id), [...(m.get(String(x.settlement_id)) ?? []), x]);
    return m;
  };
  const [ex, pay] = await Promise.all([kids('jd_settlement_expenses'), kids('jd_settlement_payments')]);
  return results.map(r => shape(r, ex.get(String(r.id)) ?? [], pay.get(String(r.id)) ?? []));
}

function query(c: Context<AppEnv>) {
  const kind = (c.req.query('kind') || 'settlement') as Kind;
  if (!KINDS.includes(kind)) fail(400, 'Choose Settlements or Referral fees.');
  const year = c.req.query('year') || nyDate().slice(0, 4);
  if (!/^\d{4}$/.test(year) || year < FIRST_YEAR) fail(400, `Settlements start in ${FIRST_YEAR}.`);
  return { kind, year };
}

settlements.get('/', async c => {
  const { kind, year } = query(c);
  await syncSettlements(c.env.DB);
  const { results: ys } = await c.env.DB.prepare('SELECT DISTINCT substr(settled_on, 1, 4) AS y FROM jd_settlements').all<{ y: string }>();
  const thisYear = nyDate().slice(0, 4);
  const years = [...new Set([FIRST_YEAR, thisYear > FIRST_YEAR ? thisYear : FIRST_YEAR, year, ...ys.map(r => r.y).filter(y => y >= FIRST_YEAR)])].sort();
  return c.json({ kind, year, years, rows: await sheet(c, kind, year), methods: SETTLEMENT_METHODS });
});

const cents = z.number().int().min(0).max(100_000_000_00).nullable().default(null);
const input = z.object({
  rev, currency: z.enum(['CAD', 'USD']).default('CAD'),
  grossCents: cents, feesCents: cents, disbursementsCents: cents, hstCents: cents, ohipCents: cents, referralFeeCents: cents,
  notes: text(4000),
  expenses: z.array(z.object({ label: z.string().trim().min(1, 'needs a name').max(120), amountCents: z.number().int().min(0).max(100_000_000_00) })).max(50).default([]),
  payments: z.array(z.object({
    payor: z.string().trim().min(1, 'is required').max(200), amountCents: z.number().int().min(1, 'must be more than $0').max(100_000_000_00),
    method: z.enum(SETTLEMENT_METHODS), receivedOn: optDate, reference: text(120),
  })).max(50).default([]),
});

settlements.patch('/:id', async c => {
  const v = await body(c, input);
  const db = c.env.DB, id = c.req.param('id'), m = c.get('member');
  const cur = await db.prepare('SELECT kind, client_matter FROM jd_settlements WHERE id = ?').bind(id).first<Row>();
  if (!cur) fail(404, 'That record no longer exists.');
  const settlement = cur!.kind === 'settlement';
  const r = await db.prepare(`UPDATE jd_settlements SET currency = ?, gross_cents = ?, fees_cents = ?, disbursements_cents = ?, hst_cents = ?, ohip_cents = ?,
      referral_fee_cents = ?, notes = ?, updated_by = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ?`)
    .bind(v.currency, v.grossCents, settlement ? v.feesCents : null, settlement ? v.disbursementsCents : null, v.hstCents, settlement ? v.ohipCents : null,
      settlement ? null : v.referralFeeCents, v.notes, m.id, nowIso(), id, v.rev).run();
  assertUpdated(r, 'This record');
  await db.batch([
    db.prepare('DELETE FROM jd_settlement_expenses WHERE settlement_id = ?').bind(id),
    db.prepare('DELETE FROM jd_settlement_payments WHERE settlement_id = ?').bind(id),
    ...(settlement ? v.expenses : []).map((e, i) => db.prepare('INSERT INTO jd_settlement_expenses (id, settlement_id, sort, label, amount_cents) VALUES (?, ?, ?, ?, ?)').bind(newId(), id, i, e.label, e.amountCents)),
    ...v.payments.map((p, i) => db.prepare('INSERT INTO jd_settlement_payments (id, settlement_id, sort, payor, amount_cents, method, received_on, reference) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(newId(), id, i, p.payor, p.amountCents, p.method, p.receivedOn, p.reference)),
  ]);
  await audit(c, settlement ? 'Updated JD Law settlement' : 'Updated JD Law referral fee', String(cur!.client_matter), 'firm');
  return c.json({ ok: true });
});

const money = (x: number | null) => (x == null ? '' : (x / 100).toFixed(2));
settlements.get('/export', async c => {
  const { kind, year } = query(c);
  await syncSettlements(c.env.DB);
  const rows = await sheet(c, kind, year);
  const settlement = kind === 'settlement';
  const head = settlement
    ? ['No.', 'Client / matter', 'File no.', 'Settled on', 'Currency', 'Gross settlement', 'Legal fees', 'Disbursements', 'HST', 'OHIP', 'Other expenses', 'Other expense details', 'Net to client', 'Received', 'Outstanding', 'Payments', 'Notes']
    : ['No.', 'Client', 'Referred to', 'Referred on', 'Currency', 'Gross settlement', 'Referral fee', 'HST', 'Expected', 'Received', 'Outstanding', 'Payments', 'Notes'];
  const pays = (r: ReturnType<typeof shape>) => r.payments.map(p => `${p.payor}: ${money(p.amountCents)} by ${p.method}${p.receivedOn ? ` on ${p.receivedOn}` : ''}${p.reference ? ` (${p.reference})` : ''}`).join('; ');
  const lines = [head.join(',')];
  for (const r of rows) {
    const x = r as Row & ReturnType<typeof shape>;
    const cells = settlement
      ? [x.number, x.clientMatter, x.fileNumber, x.settledOn, x.currency, money(x.grossCents as number | null), money(x.feesCents as number | null), money(x.disbursementsCents as number | null),
        money(x.hstCents as number | null), money(x.ohipCents as number | null), money(x.otherCents), x.expenses.map(e => `${e.label}: ${money(e.amountCents)}`).join('; '),
        money(x.netToClientCents), money(x.receivedCents), money(x.outstandingCents), pays(x), x.notes]
      : [x.number, x.clientMatter, x.referredTo, x.settledOn, x.currency, money(x.grossCents as number | null), money(x.referralFeeCents as number | null), money(x.hstCents as number | null),
        money(x.expectedCents), money(x.receivedCents), money(x.outstandingCents), pays(x), x.notes];
    lines.push(cells.map(csvCell).join(','));
  }
  await audit(c, `Exported JD Law ${settlement ? 'settlements' : 'referral fees'}`, year, 'firm');
  return new Response('﻿' + lines.join('\r\n'), { headers: {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="JD Law ${settlement ? 'settlements' : 'referral fees'} ${year}.csv"`,
  } });
});
