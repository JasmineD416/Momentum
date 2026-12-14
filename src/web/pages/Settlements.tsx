import { useState } from 'react';
import { api, qs } from '../api';
import { fmtDate, money, parseCents } from '../format';
import { href } from '../router';
import { DataTable, Loaded, Modal, PageHead, useLoad, useToast } from '../ui';

type Kind = 'settlement' | 'referral';
type Expense = { label: string; amountCents: number };
type Payment = { payor: string; amountCents: number; method: string; receivedOn: string; reference: string };
type Row = {
  id: string; number: number; kind: Kind; clientMatter: string; fileNumber: string; settledOn: string; referredTo: string; currency: string; rev: number;
  grossCents: number | null; feesCents: number | null; disbursementsCents: number | null; hstCents: number | null; ohipCents: number | null; referralFeeCents: number | null;
  notes: string; expenses: Expense[]; payments: Payment[]; sourceOk: boolean;
  otherCents: number; netToClientCents: number | null; expectedCents: number | null; receivedCents: number; outstandingCents: number | null;
};
type Sheet = { kind: Kind; year: string; years: string[]; rows: Row[]; methods: string[] };

const m = (c: number | null | undefined, cur: string) => (c == null ? <span className="muted">—</span> : money(c, cur));
const owing = (r: Row) => r.outstandingCents == null ? <span className="muted">—</span>
  : r.outstandingCents === 0 ? <span className="pill ok">Paid</span>
  : r.outstandingCents < 0 ? <span className="pill warn">{money(-r.outstandingCents, r.currency)} over</span>
  : <strong>{money(r.outstandingCents, r.currency)}</strong>;

/** Accounting › JD Law settlements (from 2026): settled files from the File chart and referral fees from referred PNCs. */
export function Settlements() {
  const [kind, setKind] = useState<Kind>('settlement');
  const [year, setYear] = useState('');
  const [edit, setEdit] = useState<Row | null>(null);
  const [tick, setTick] = useState(0);
  const toast = useToast();
  const s = useLoad(() => api.get<Sheet>(`/api/accounting/settlements${qs({ kind, year: year || undefined })}`), [kind, year, tick]);
  const settlement = kind === 'settlement';
  return (
    <>
      <PageHead title="JD Law settlements"
        sub="Settled files and referral fees, from 2026. A file marked Settled in the File chart, or a PNC referred to another lawyer, appears here on its own; enter the figures and the payments received."
        actions={<Loaded state={s}>{x => <button type="button" className="btn" onClick={() => api.download(`/api/accounting/settlements/export${qs({ kind, year: x.year })}`,
          `JD Law ${settlement ? 'settlements' : 'referral fees'} ${x.year}.csv`).catch(e => toast((e as Error).message))}>Export CSV</button>}</Loaded>} />
      <div className="tabs" role="tablist">
        <button type="button" role="tab" aria-selected={settlement} onClick={() => setKind('settlement')}>Settlements</button>
        <button type="button" role="tab" aria-selected={!settlement} onClick={() => setKind('referral')}>Referral fees</button>
      </div>
      <Loaded state={s}>{x => {
        const cur = (c: string) => x.rows.filter(r => r.currency === c);
        const total = (k: keyof Row, c: string) => cur(c).reduce((a, r) => a + (Number(r[k]) || 0), 0);
        const currencies = [...new Set(x.rows.map(r => r.currency))];
        return (
          <>
            <div className="tabs" role="tablist" aria-label="Year">
              {x.years.map(y => <button type="button" role="tab" key={y} aria-selected={y === x.year} onClick={() => setYear(y)}>{y}</button>)}
            </div>
            <div className="tiles">
              {currencies.map(c => (settlement ? [
                ['Gross settlements', total('grossCents', c)], ['Legal fees', total('feesCents', c)], ['Net to clients', total('netToClientCents', c)], ['Received', total('receivedCents', c)],
              ] : [
                ['Referral fees expected', total('expectedCents', c)], ['Received', total('receivedCents', c)], ['Outstanding', total('outstandingCents', c)],
              ]).map(([k, v]) => (
                <div className="tile" key={`${c}${k}`}><div className="k">{k}, {x.year}{currencies.length > 1 ? ` (${c})` : ''}</div><div className="v">{money(Number(v), c)}</div></div>
              )))}
              <div className="tile"><div className="k">{settlement ? 'Files settled' : 'Files referred'}, {x.year}</div><div className="v">{x.rows.length}</div></div>
            </div>
            <section className="card">
              <DataTable rows={x.rows} rowKey={r => r.id} no={r => r.number}
                empty={settlement ? <>No settled files in {x.year} yet. Mark a file <strong>Settled</strong> in the <a href={href('file-chart')}>File chart</a> and it appears here.</>
                  : <>No PNCs referred out in {x.year} yet. A PNC marked Referred in the <a href={href('pncs')}>PNC tracker</a> appears here.</>}
                search={{ placeholder: 'Search client, file number, payor', text: r => [r.clientMatter, r.fileNumber, r.referredTo, ...r.payments.map(p => `${p.payor} ${p.reference}`)].join(' ') }}
                columns={settlement ? [
                  { label: 'Client / matter', render: r => <>{r.clientMatter}{r.fileNumber && <div className="muted">{r.fileNumber}</div>}{!r.sourceOk && <div className="pill warn">No longer marked Settled</div>}</> },
                  { label: 'Settled on', render: r => fmtDate(r.settledOn) },
                  { label: 'Gross settlement', num: true, render: r => m(r.grossCents, r.currency) },
                  { label: 'Legal fees', num: true, render: r => m(r.feesCents, r.currency) },
                  { label: 'Disbursements', num: true, render: r => m(r.disbursementsCents, r.currency) },
                  { label: 'HST', num: true, render: r => m(r.hstCents, r.currency) },
                  { label: 'OHIP', num: true, render: r => m(r.ohipCents, r.currency) },
                  { label: 'Other expenses', num: true, render: r => r.expenses.length ? <span title={r.expenses.map(e => `${e.label}: ${money(e.amountCents, r.currency)}`).join('\n')}>{money(r.otherCents, r.currency)}<div className="muted">{r.expenses.map(e => e.label).join(', ')}</div></span> : <span className="muted">—</span> },
                  { label: 'Net to client', num: true, render: r => r.netToClientCents == null ? <span className="muted">—</span> : <strong className={r.netToClientCents < 0 ? 'bad' : ''}>{money(r.netToClientCents, r.currency)}</strong> },
                  { label: 'Payments received', render: r => <Pays r={r} /> },
                  { label: 'Outstanding', num: true, render: owing },
                  { label: '', render: r => <button type="button" className="btn sm" onClick={() => setEdit(r)}>Edit</button> },
                ] : [
                  { label: 'Client', render: r => <>{r.clientMatter}{!r.sourceOk && <div className="pill warn">No longer marked Referred</div>}</> },
                  { label: 'Referred to', render: r => r.referredTo || <span className="muted">—</span> },
                  { label: 'Referred on', render: r => fmtDate(r.settledOn) },
                  { label: 'Gross settlement', num: true, render: r => m(r.grossCents, r.currency) },
                  { label: 'Referral fee', num: true, render: r => m(r.referralFeeCents, r.currency) },
                  { label: 'HST', num: true, render: r => m(r.hstCents, r.currency) },
                  { label: 'Payments received', render: r => <Pays r={r} /> },
                  { label: 'Outstanding', num: true, render: owing },
                  { label: '', render: r => <button type="button" className="btn sm" onClick={() => setEdit(r)}>Edit</button> },
                ]} />
            </section>
            {edit && <Editor row={edit} methods={x.methods} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); setTick(t => t + 1); toast('Saved.'); }} />}
          </>
        );
      }}</Loaded>
    </>
  );
}

function Pays({ r }: { r: Row }) {
  if (!r.payments.length) return <span className="muted">None yet</span>;
  return <ul className="plain">{r.payments.map((p, i) => <li key={i}>{p.payor}: {money(p.amountCents, r.currency)} <span className="muted">· {p.method}{p.receivedOn ? ` · ${fmtDate(p.receivedOn)}` : ''}</span></li>)}</ul>;
}

const toStr = (c: number | null | undefined) => (c == null ? '' : (c / 100).toFixed(2));

function Editor({ row, methods, onClose, onSaved }: { row: Row; methods: string[]; onClose: () => void; onSaved: () => void }) {
  const settlement = row.kind === 'settlement';
  const [f, setF] = useState({
    currency: row.currency, gross: toStr(row.grossCents), fees: toStr(row.feesCents), disb: toStr(row.disbursementsCents), hst: toStr(row.hstCents),
    ohip: toStr(row.ohipCents), referralFee: toStr(row.referralFeeCents), notes: row.notes,
  });
  const [ex, setEx] = useState(row.expenses.map(e => ({ label: e.label, amount: toStr(e.amountCents) })));
  const [pays, setPays] = useState(row.payments.map(p => ({ ...p, amount: toStr(p.amountCents) })));
  const [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const c = (s: string) => (s.trim() ? parseCents(s) : null);
  const n = (s: string) => c(s) ?? 0;
  const other = ex.reduce((a, e) => a + n(e.amount), 0), received = pays.reduce((a, p) => a + n(p.amount), 0);
  const net = settlement && f.gross.trim() ? n(f.gross) - n(f.fees) - n(f.disb) - n(f.hst) - n(f.ohip) - other : null;
  const expected = settlement ? (f.gross.trim() ? n(f.gross) : null) : f.referralFee.trim() ? n(f.referralFee) + n(f.hst) : null;
  const money$ = (label: string, k: keyof typeof f, help?: string) => (
    <div className="field"><label htmlFor={`s-${k}`}>{label}</label><input id={`s-${k}`} inputMode="decimal" placeholder="0.00" value={f[k]} onChange={e => setF({ ...f, [k]: e.target.value })} />{help && <small>{help}</small>}</div>
  );

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const amounts: [string, string][] = settlement
      ? [['Gross settlement', f.gross], ['Legal fees', f.fees], ['Disbursements', f.disb], ['HST', f.hst], ['OHIP', f.ohip]]
      : [['Gross settlement', f.gross], ['Referral fee', f.referralFee], ['HST', f.hst]];
    for (const [l, v] of amounts) if (v.trim() && !(parseCents(v) >= 0)) return setErr(`${l}: enter an amount like 1250.00.`);
    for (const [i, x] of ex.entries()) {
      if (!x.label.trim()) return setErr(`Other expense ${i + 1}: give it a name.`);
      if (!(parseCents(x.amount) >= 0)) return setErr(`${x.label}: enter an amount like 1250.00.`);
    }
    for (const [i, p] of pays.entries()) {
      if (!p.payor.trim()) return setErr(`Payment ${i + 1}: who sent it?`);
      if (!(parseCents(p.amount) > 0)) return setErr(`Payment from ${p.payor}: enter the amount received.`);
      if (!p.method) return setErr(`Payment from ${p.payor}: choose how it was paid.`);
    }
    setBusy(true); setErr('');
    try {
      await api.patch(`/api/accounting/settlements/${row.id}`, {
        rev: row.rev, currency: f.currency, notes: f.notes,
        grossCents: c(f.gross), feesCents: c(f.fees), disbursementsCents: c(f.disb), hstCents: c(f.hst), ohipCents: c(f.ohip), referralFeeCents: c(f.referralFee),
        expenses: ex.map(x => ({ label: x.label.trim(), amountCents: parseCents(x.amount) })),
        payments: pays.map(p => ({ payor: p.payor.trim(), amountCents: parseCents(p.amount), method: p.method, receivedOn: p.receivedOn, reference: p.reference.trim() })),
      });
      onSaved();
    } catch (x) { setErr((x as Error).message); setBusy(false); }
  };

  return (
    <Modal title={`${settlement ? 'Settlement' : 'Referral fee'}: ${row.clientMatter}`} onClose={onClose} footer={null}>
      <form onSubmit={save} noValidate>
        <p className="muted" style={{ marginTop: 0 }}>
          No. {row.number} · {settlement ? `Settled ${fmtDate(row.settledOn)}${row.fileNumber ? ` · File ${row.fileNumber}` : ''}` : `Referred ${fmtDate(row.settledOn)}${row.referredTo ? ` to ${row.referredTo}` : ''}`}
        </p>
        <div className="fgrid">
          <div className="field"><label htmlFor="s-cur">Currency</label><select id="s-cur" value={f.currency} onChange={e => setF({ ...f, currency: e.target.value })}><option>CAD</option><option>USD</option></select></div>
          {money$('Gross settlement', 'gross', settlement ? undefined : 'The settlement the other lawyer obtained, if known.')}
          {settlement ? <>
            {money$('Legal fees', 'fees')}
            {money$('Disbursements', 'disb')}
            {money$('HST', 'hst')}
            {money$('OHIP', 'ohip', 'OHIP subrogated claim repaid from the settlement.')}
          </> : <>
            {money$('Referral fee', 'referralFee', 'The fee the other lawyer pays JD Law.')}
            {money$('HST on the referral fee', 'hst')}
          </>}
        </div>

        {settlement && <>
          <h4>Other expenses</h4>
          {ex.map((x, i) => (
            <div className="fgrid" key={i}>
              <div className="field"><label htmlFor={`ex-l-${i}`}>Expense {i + 1}</label><input id={`ex-l-${i}`} placeholder="e.g. Medical records" value={x.label} onChange={e => setEx(ex.map((y, j) => j === i ? { ...y, label: e.target.value } : y))} /></div>
              <div className="field"><label htmlFor={`ex-a-${i}`}>Amount</label>
                <div style={{ display: 'flex', gap: 6 }}><input id={`ex-a-${i}`} inputMode="decimal" placeholder="0.00" value={x.amount} onChange={e => setEx(ex.map((y, j) => j === i ? { ...y, amount: e.target.value } : y))} />
                  <button type="button" className="btn ghost sm" aria-label={`Remove expense ${i + 1}`} onClick={() => setEx(ex.filter((_, j) => j !== i))}>Remove</button></div></div>
            </div>
          ))}
          <button type="button" className="btn sm" onClick={() => setEx([...ex, { label: '', amount: '' }])}>+ Add an expense</button>
          <div className="note" style={{ marginTop: 12 }}>
            <strong>Net payment to the client: {net == null ? 'enter the gross settlement' : money(net, f.currency)}</strong>
            <div className="muted">Gross settlement less legal fees, disbursements, HST, OHIP and other expenses.</div>
          </div>
        </>}

        <h4>Payments received</h4>
        {!pays.length && <p className="muted">None yet. Add one for each cheque, wire or e-transfer, including split cheques and payments from different parties.</p>}
        {pays.map((p, i) => {
          const set = (k: string, v: string) => setPays(pays.map((y, j) => j === i ? { ...y, [k]: v } : y));
          return (
            <fieldset className="fgrid payrow" key={i} style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 10, marginBottom: 8 }}>
              <legend className="lbl">Payment {i + 1}</legend>
              <div className="field"><label htmlFor={`p-w-${i}`}>Paid by</label><input id={`p-w-${i}`} placeholder="e.g. the insurer or defence lawyer" value={p.payor} onChange={e => set('payor', e.target.value)} /></div>
              <div className="field"><label htmlFor={`p-a-${i}`}>Amount</label><input id={`p-a-${i}`} inputMode="decimal" placeholder="0.00" value={p.amount} onChange={e => set('amount', e.target.value)} /></div>
              <div className="field"><label htmlFor={`p-m-${i}`}>Method</label><select id={`p-m-${i}`} value={p.method} onChange={e => set('method', e.target.value)}><option value="">—</option>{methods.map(x => <option key={x}>{x}</option>)}</select></div>
              <div className="field"><label htmlFor={`p-d-${i}`}>Received on</label><input id={`p-d-${i}`} type="date" value={p.receivedOn} onChange={e => set('receivedOn', e.target.value)} /></div>
              <div className="field"><label htmlFor={`p-r-${i}`}>Cheque no. or reference</label><input id={`p-r-${i}`} value={p.reference} onChange={e => set('reference', e.target.value)} /></div>
              <div className="field" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn ghost sm" onClick={() => setPays(pays.filter((_, j) => j !== i))}>Remove payment</button></div>
            </fieldset>
          );
        })}
        <button type="button" className="btn sm" onClick={() => setPays([...pays, { payor: '', amountCents: 0, amount: '', method: '', receivedOn: '', reference: '' }])}>+ Add a payment</button>
        <div className="note" style={{ marginTop: 12 }}>
          Received {money(received, f.currency)}{expected != null && <> of {money(expected, f.currency)} expected · {expected - received === 0 ? 'paid in full' : expected - received > 0 ? `${money(expected - received, f.currency)} outstanding` : `${money(received - expected, f.currency)} more than expected`}</>}
        </div>

        <div className="field" style={{ marginTop: 12 }}><label htmlFor="s-notes">Notes</label><textarea id="s-notes" rows={2} value={f.notes} onChange={e => setF({ ...f, notes: e.target.value })} /></div>
        {err && <p className="err" role="alert">{err}</p>}
        <div className="form-actions"><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button type="submit" className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button></div>
      </form>
    </Modal>
  );
}
