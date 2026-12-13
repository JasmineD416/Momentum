import { useEffect, useState } from 'react';
import { api } from '../api';
import { businessToday, fmtDate, money, parseCents } from '../format';
import { href } from '../router';
import { useSession } from '../session';
import { DataTable, Loaded, Modal, PageHead, Pill, useLoad, useToast } from '../ui';

/** Properties: Accounts Payable. One row per bill; the service provider comes from the Properties contacts. */
type FileRow = { id: string; fileName: string; size: number };
type Bill = {
  id: string; no: number; contactId: string | null; providerName: string; providerCompany: string; description: string; serviceDate: string; propertyId: string | null; propertyName: string | null;
  invoiceDate: string; amountCents: number; noHst: boolean; hstCents: number; totalCents: number; depositCents: number | null; invoiceLink: string;
  payMethod: string; cardHow: string; cardFeePct: number | null; etransferEmail: string; bankDetails: string; bankDetailsWhere: string;
  status: 'Unpaid' | 'Paid' | 'Void'; paidDate: string; comments: string; enteredByName: string | null; updatedByName: string | null; createdAt: string; updatedAt: string; rev: number;
  contactPhone: string | null; contactEmail: string | null; contactCity: string | null; contactRole: string | null; files: FileRow[];
};
type Contact = { id: string; name: string; organization: string; role: string; email: string; phone: string; city: string; notes?: string; status: string };
type PropertyLite = { id: string; name: string; status: string };

export const HST_RATE = 0.13; // Ontario
const due = (b: { totalCents: number; depositCents: number | null }) => b.totalCents - (b.depositCents ?? 0);
const dollars = (c: number | null | undefined) => (c == null ? '' : (c / 100).toFixed(2));
function payText(b: Pick<Bill, 'payMethod' | 'cardHow' | 'cardFeePct' | 'etransferEmail' | 'bankDetails' | 'bankDetailsWhere'>) {
  switch (b.payMethod) {
    case 'Credit card': return `Credit card: ${b.cardHow || 'how not set'}${b.cardFeePct != null ? `; ${b.cardFeePct}% fee` : ''}`;
    case 'E-transfer': return `E-transfer to ${b.etransferEmail}`;
    case 'EFT/Wire': return `EFT/Wire: bank details ${b.bankDetails === 'Yes' ? `on file${b.bankDetailsWhere ? ` (${b.bankDetailsWhere})` : ''}` : 'needed'}`;
    default: return b.payMethod || '';
  }
}

function csv(rows: Bill[]) {
  const cell = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const head = ['No.', 'Service provider', 'Company', 'Phone', 'Email', 'Description of services', 'Date of services', 'Property', 'Invoice date', 'Amount', 'HST', 'No HST', 'Total', 'Deposit paid', 'Amount due',
    'Payment method', 'Payment details', 'Card processing fee %', 'Invoice link', 'Invoice files', 'Status', 'Paid date', 'Comments', 'Entered by'];
  const lines = rows.map(b => [b.no, b.providerName, b.providerCompany, b.contactPhone, b.contactEmail, b.description, b.serviceDate, b.propertyName, b.invoiceDate, dollars(b.amountCents), dollars(b.hstCents),
    b.noHst ? 'Yes' : '', dollars(b.totalCents), dollars(b.depositCents), dollars(due(b)), b.payMethod, payText(b), b.cardFeePct ?? '', b.invoiceLink, b.files.map(f => f.fileName).join('; '), b.status, b.paidDate, b.comments, b.enteredByName]);
  return [head, ...lines].map(r => r.map(cell).join(',')).join('\r\n');
}

export function Payables() {
  const list = useLoad(() => api.get<{ payables: Bill[]; methods: string[]; cardHow: string[] }>('/api/payables'), []);
  const props = useLoad(() => api.get<{ properties: PropertyLite[] }>('/api/properties'), []);
  const [status, setStatus] = useState<'Unpaid' | 'Paid' | 'Void' | ''>('Unpaid'), [prop, setProp] = useState(''), [editing, setEditing] = useState<Bill | 'new' | null>(null);
  const properties = [...(props.data?.properties ?? [])].sort((a, b) => Number(a.status !== 'Active') - Number(b.status !== 'Active') || a.name.localeCompare(b.name));
  return (
    <>
      <PageHead title="Accounts payable" sub="Bills from service providers for the properties. Pick the provider from the Properties contacts so their phone and email are right here for follow-up; how they take payment is remembered for their next bill."
        actions={<button className="btn primary" onClick={() => setEditing('new')}>Add bill</button>} />
      <Loaded state={list}>{x => {
        const rows = x.payables.filter(b => (!status || b.status === status) && (!prop || b.propertyId === prop));
        const sum = (f: (b: Bill) => number) => rows.filter(b => b.status !== 'Void').reduce((n, b) => n + f(b), 0);
        const download = () => {
          const url = URL.createObjectURL(new Blob(['﻿' + csv(rows)], { type: 'text/csv;charset=utf-8' }));
          const a = document.createElement('a'); a.href = url; a.download = `accounts-payable-${businessToday()}.csv`; a.click(); URL.revokeObjectURL(url);
        };
        return (
          <>
            <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
              {(['Unpaid', 'Paid', 'Void', ''] as const).map(s => <button key={s} className={`btn sm${s === status ? ' primary' : ' ghost'}`} onClick={() => setStatus(s)}>{s || 'All'}{s === 'Unpaid' ? ` (${x.payables.filter(b => b.status === 'Unpaid').length})` : ''}</button>)}
              <select aria-label="Property" value={prop} onChange={e => setProp(e.target.value)}><option value="">All properties</option>{properties.map(p => <option key={p.id} value={p.id}>{p.name}{p.status !== 'Active' ? ' (sold)' : ''}</option>)}</select>
              <button className="btn sm ghost" onClick={download} disabled={!rows.length}>Download CSV</button>
            </div>
            <DataTable rows={rows} rowKey={b => b.id} no={false} empty={status === 'Unpaid' ? 'Nothing unpaid.' : 'No bills yet. Select Add bill to enter the first one.'}
              rowClass={b => (b.status === 'Void' ? 'muted' : '')}
              search={{ placeholder: 'Search provider, property, description, comments', text: b => [b.no, b.providerName, b.providerCompany, b.description, b.propertyName, b.comments, b.payMethod, b.enteredByName].join(' ') }}
              columns={[
                { label: 'No.', num: true, render: b => <button className="linkbtn" onClick={() => setEditing(b)}><strong>{b.no}</strong></button> },
                { label: 'Service provider', render: b => <><strong>{b.providerName}</strong>{b.providerCompany && <div>{b.providerCompany}</div>}
                  <div className="muted" style={{ fontSize: 12 }}>{b.contactPhone && <a href={`tel:${b.contactPhone}`}>{b.contactPhone}</a>}{b.contactPhone && b.contactEmail && ' · '}{b.contactEmail && <a href={`mailto:${b.contactEmail}`}>{b.contactEmail}</a>}</div></> },
                { label: 'Services', render: b => <><div style={{ minWidth: 180, maxWidth: 280, whiteSpace: 'pre-wrap' }}>{b.description}</div><div className="muted">{b.serviceDate ? `Done ${fmtDate(b.serviceDate)}` : ''}</div></> },
                { label: 'Property', render: b => b.propertyName ?? '—' },
                { label: 'Invoice date', render: b => (b.invoiceDate ? fmtDate(b.invoiceDate) : '—') },
                { label: 'Amount', num: true, render: b => money(b.amountCents) },
                { label: 'HST', num: true, render: b => (b.noHst ? <span className="muted">No HST</span> : money(b.hstCents)) },
                { label: 'Total', num: true, render: b => money(b.totalCents) },
                { label: 'Deposit', num: true, render: b => (b.depositCents ? money(b.depositCents) : '—') },
                { label: 'Amount due', num: true, render: b => <strong>{b.status === 'Unpaid' ? money(due(b)) : '—'}</strong> },
                { label: 'Payment', render: b => <span style={{ fontSize: 12.5 }}>{payText(b) || <span className="muted">Not set</span>}</span> },
                { label: 'Invoice', render: b => <>{b.invoiceLink && <div><a href={b.invoiceLink} target="_blank" rel="noreferrer noopener">Link</a></div>}
                  {b.files.map(f => <div key={f.id}><a href={`/api/payables/${b.id}/files/${f.id}`} target="_blank" rel="noreferrer">{f.fileName}</a></div>)}{!b.invoiceLink && !b.files.length && <span className="muted">—</span>}</> },
                { label: 'Status', render: b => <><Pill cls={b.status === 'Paid' ? 'ok' : b.status === 'Unpaid' ? 'warn' : ''}>{b.status}</Pill>{b.paidDate && <div className="muted">{fmtDate(b.paidDate)}</div>}</> },
                { label: 'Comments', render: b => <div style={{ minWidth: 140, maxWidth: 240, fontSize: 12.5, whiteSpace: 'pre-wrap' }}>{b.comments}</div> },
                { label: 'Entered by', render: b => b.enteredByName ?? '—' },
              ]}
              foot={rows.length ? <tfoot><tr><td colSpan={5}><strong>Total{status ? ` (${status.toLowerCase()})` : ' (not void)'}</strong></td>
                <td className="num">{money(sum(b => b.amountCents))}</td><td className="num">{money(sum(b => b.hstCents))}</td><td className="num">{money(sum(b => b.totalCents))}</td>
                <td className="num">{money(sum(b => b.depositCents ?? 0))}</td><td className="num"><strong>{money(sum(b => (b.status === 'Unpaid' ? due(b) : 0)))}</strong></td><td colSpan={5} /></tr></tfoot> : undefined} />
          </>
        );
      }}</Loaded>
      {editing && <BillEditor bill={editing === 'new' ? null : editing} properties={properties} methods={list.data?.methods ?? []} cardHow={list.data?.cardHow ?? []}
        onClose={() => setEditing(null)} onSaved={() => list.reload()} />}
    </>
  );
}

type Form = {
  contactId: string; description: string; serviceDate: string; propertyId: string; invoiceDate: string; amount: string; noHst: boolean; hst: string; hstTouched: boolean; deposit: string; invoiceLink: string;
  payMethod: string; cardHow: string; cardFeePct: string; etransferEmail: string; bankDetails: string; bankDetailsWhere: string; status: Bill['status']; paidDate: string; comments: string;
};
const fromBill = (b: Bill | null): Form => ({
  contactId: b?.contactId ?? '', description: b?.description ?? '', serviceDate: b?.serviceDate ?? '', propertyId: b?.propertyId ?? '', invoiceDate: b?.invoiceDate ?? '',
  amount: b ? dollars(b.amountCents) : '', noHst: b?.noHst ?? false, hst: b ? dollars(b.hstCents) : '', hstTouched: !!b, deposit: dollars(b?.depositCents), invoiceLink: b?.invoiceLink ?? '',
  payMethod: b?.payMethod ?? '', cardHow: b?.cardHow ?? '', cardFeePct: b?.cardFeePct == null ? '' : String(b.cardFeePct), etransferEmail: b?.etransferEmail ?? '',
  bankDetails: b?.bankDetails ?? '', bankDetailsWhere: b?.bankDetailsWhere ?? '', status: b?.status ?? 'Unpaid', paidDate: b?.paidDate ?? '', comments: b?.comments ?? '',
});

function BillEditor({ bill, properties, methods, cardHow, onClose, onSaved }: { bill: Bill | null; properties: PropertyLite[]; methods: string[]; cardHow: string[]; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const { me } = useSession();
  const contacts = useLoad(() => api.get<{ contacts: Contact[] }>('/api/contacts?division=properties'), []);
  const [f, setF] = useState<Form>(fromBill(bill));
  const [vendor, setVendor] = useState<Contact | null>(null);
  const [files, setFiles] = useState<FileRow[]>(bill?.files ?? []), [pending, setPending] = useState<File[]>([]);
  const [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const set = (p: Partial<Form>) => setF(x => ({ ...x, ...p }));

  // Choosing the provider shows their details and fills in how they take payment (and their property, if they have just one).
  useEffect(() => {
    if (!f.contactId) { setVendor(null); return; }
    let live = true;
    api.get<{ contact: Contact; payment: Record<string, any> | null; propertyIds: string[] }>(`/api/payables/vendor/${f.contactId}`).then(r => {
      if (!live) return;
      setVendor(r.contact);
      if (bill && bill.contactId === f.contactId) return;
      setF(x => ({
        ...x, propertyId: x.propertyId || (r.propertyIds.length === 1 ? r.propertyIds[0] : ''),
        ...(r.payment ? { payMethod: r.payment.payMethod, cardHow: r.payment.cardHow, cardFeePct: r.payment.cardFeePct == null ? '' : String(r.payment.cardFeePct), etransferEmail: r.payment.etransferEmail, bankDetails: r.payment.bankDetails, bankDetailsWhere: r.payment.bankDetailsWhere } : {}),
      }));
    }).catch(() => setVendor(null));
    return () => { live = false; };
  }, [f.contactId]); // eslint-disable-line react-hooks/exhaustive-deps

  const amount = parseCents(f.amount || '0');
  const hst = f.noHst ? 0 : f.hstTouched ? parseCents(f.hst || '0') : Math.round((Number.isNaN(amount) ? 0 : amount) * HST_RATE);
  const total = (Number.isNaN(amount) ? 0 : amount) + (Number.isNaN(hst) ? 0 : hst);
  const deposit = f.deposit.trim() ? parseCents(f.deposit) : null;
  const options = [...(contacts.data?.contacts ?? [])].filter(c => c.status === 'Active' || c.id === f.contactId).sort((a, b) => a.name.localeCompare(b.name));

  const save = async () => {
    setErr('');
    if (Number.isNaN(amount) || Number.isNaN(hst) || (deposit !== null && Number.isNaN(deposit))) { setErr('Enter amounts as dollars and cents, for example 1250.00.'); return; }
    const fee = f.cardFeePct.trim() ? Number(f.cardFeePct) : null;
    if (fee !== null && Number.isNaN(fee)) { setErr('Enter the card fee as a number, for example 2.4.'); return; }
    const payload = {
      contactId: f.contactId, description: f.description, serviceDate: f.serviceDate, propertyId: f.propertyId || null, invoiceDate: f.invoiceDate,
      amountCents: amount, noHst: f.noHst, hstCents: hst, depositCents: deposit, invoiceLink: f.invoiceLink.trim(),
      payMethod: f.payMethod, cardHow: f.cardHow, cardFeePct: fee, etransferEmail: f.etransferEmail.trim(), bankDetails: f.bankDetails, bankDetailsWhere: f.bankDetailsWhere,
      status: f.status, paidDate: f.status === 'Paid' ? f.paidDate : '', comments: f.comments,
    };
    setBusy(true);
    try {
      let id = bill?.id;
      if (bill) await api.patch(`/api/payables/${bill.id}`, { ...payload, rev: bill.rev });
      else { const r = await api.post<{ id: string; no: number }>('/api/payables', payload); id = r.id; toast(`Bill No. ${r.no} added.`); }
      for (const file of pending) { try { await api.upload(`/api/payables/${id}/files`, file); } catch (e) { toast(`${file.name}: ${(e as Error).message}`); } }
      if (bill) toast('Bill saved.');
      onSaved(); onClose();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const removeFile = async (fl: FileRow) => { await api.post(`/api/payables/${bill!.id}/files/${fl.id}/remove`, {}); setFiles(x => x.filter(y => y.id !== fl.id)); onSaved(); };

  return (
    <Modal title={bill ? `Bill No. ${bill.no}` : 'Add bill'} onClose={onClose}
      footer={<><button className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !f.contactId || !f.description.trim()} onClick={save}>{busy ? 'Saving…' : 'Save'}</button></>}>
      <h4 style={{ marginTop: 0 }}>Service provider</h4>
      <div className="fgrid">
        <div className="field full"><label htmlFor="ap-ct">Service provider (Properties contacts)</label>
          <select id="ap-ct" value={f.contactId} onChange={e => set({ contactId: e.target.value })}>
            <option value="">Choose…</option>{options.map(c => <option key={c.id} value={c.id}>{c.name}{c.organization ? ` · ${c.organization}` : ''}{c.role ? ` (${c.role})` : ''}{c.city ? ` · ${c.city}` : ''}</option>)}</select>
          <p className="help">Not in the list? Add them in <a href={href('contacts/properties')} target="_blank" rel="noreferrer">Properties › Contacts</a> first, then reopen this bill.</p></div>
      </div>
      {vendor && <div className="card" style={{ padding: 10, marginBottom: 8 }}>
        <strong>{vendor.name}</strong>{vendor.organization && <> · {vendor.organization}</>}{vendor.role && <span className="muted"> · {vendor.role}</span>}
        <div>{vendor.phone && <a href={`tel:${vendor.phone}`}>{vendor.phone}</a>}{vendor.phone && vendor.email && ' · '}{vendor.email && <a href={`mailto:${vendor.email}`}>{vendor.email}</a>}{vendor.city && <span className="muted"> · {vendor.city}</span>}</div>
        {vendor.notes && <div className="muted" style={{ fontSize: 12, whiteSpace: 'pre-wrap', marginTop: 4 }}>{vendor.notes.slice(0, 400)}</div>}
      </div>}
      <h4>Services</h4>
      <div className="fgrid">
        <div className="field full"><label htmlFor="ap-desc">Description of services provided</label><textarea id="ap-desc" rows={2} value={f.description} maxLength={2000} onChange={e => set({ description: e.target.value })} /></div>
        <div className="field"><label htmlFor="ap-sd">Date of services</label><input id="ap-sd" type="date" value={f.serviceDate} onChange={e => set({ serviceDate: e.target.value })} /></div>
        <div className="field"><label htmlFor="ap-prop">Property</label><select id="ap-prop" value={f.propertyId} onChange={e => set({ propertyId: e.target.value })}>
          <option value="">—</option>{properties.map(p => <option key={p.id} value={p.id}>{p.name}{p.status !== 'Active' ? ' (sold)' : ''}</option>)}</select></div>
        <div className="field"><label htmlFor="ap-id">Invoice date</label><input id="ap-id" type="date" value={f.invoiceDate} onChange={e => set({ invoiceDate: e.target.value })} /></div>
      </div>
      <h4>Amounts</h4>
      <div className="fgrid">
        <div className="field"><label htmlFor="ap-amt">Amount for service ($)</label><input id="ap-amt" inputMode="decimal" value={f.amount} onChange={e => set({ amount: e.target.value })} placeholder="0.00" /></div>
        <div className="field"><label htmlFor="ap-hst">HST ($)</label><input id="ap-hst" inputMode="decimal" disabled={f.noHst} value={f.noHst ? '' : f.hstTouched ? f.hst : dollars(hst)} onChange={e => set({ hst: e.target.value, hstTouched: true })} />
          <label className="chk" style={{ marginTop: 4 }}><input type="checkbox" checked={f.noHst} onChange={e => set({ noHst: e.target.checked })} /> No HST</label>
          {!f.noHst && <p className="help">Fills in at 13%; type over it if the invoice shows a different amount.</p>}</div>
        <div className="field"><label>Total</label><div style={{ padding: '6px 0', fontWeight: 600 }}>{money(total)}</div></div>
        <div className="field"><label htmlFor="ap-dep">Deposit paid, if any ($)</label><input id="ap-dep" inputMode="decimal" value={f.deposit} onChange={e => set({ deposit: e.target.value })} /></div>
        <div className="field"><label>Amount due</label><div style={{ padding: '6px 0', fontWeight: 600 }}>{money(total - (deposit && !Number.isNaN(deposit) ? deposit : 0))}</div></div>
      </div>
      <h4>How the vendor takes payment</h4>
      <div className="fgrid">
        <div className="field"><label htmlFor="ap-pm">Accepted method of payment</label><select id="ap-pm" value={f.payMethod} onChange={e => set({ payMethod: e.target.value })}>
          <option value="">Not known yet</option>{methods.map(m => <option key={m} value={m}>{m}</option>)}</select></div>
        {f.payMethod === 'Credit card' && <>
          <div className="field"><label htmlFor="ap-ch">How we pay by card</label><select id="ap-ch" value={f.cardHow} onChange={e => set({ cardHow: e.target.value })}><option value="">Choose…</option>{cardHow.map(h => <option key={h} value={h}>{h}</option>)}</select></div>
          <div className="field"><label htmlFor="ap-fee">Card processing fee (%)</label><input id="ap-fee" inputMode="decimal" value={f.cardFeePct} onChange={e => set({ cardFeePct: e.target.value })} placeholder="e.g. 2.4" />
            {f.cardFeePct && !Number.isNaN(Number(f.cardFeePct)) && <p className="help">About {money(Math.round(total * Number(f.cardFeePct) / 100))} on this bill.</p>}</div>
        </>}
        {f.payMethod === 'E-transfer' && <div className="field"><label htmlFor="ap-et">E-transfer email confirmed as acceptable</label><input id="ap-et" type="email" value={f.etransferEmail} onChange={e => set({ etransferEmail: e.target.value })} /></div>}
        {f.payMethod === 'EFT/Wire' && <>
          <div className="field"><label htmlFor="ap-bd">Do we have their bank details?</label><select id="ap-bd" value={f.bankDetails} onChange={e => set({ bankDetails: e.target.value })}><option value="">Choose…</option><option>Yes</option><option>No</option></select></div>
          {f.bankDetails === 'Yes' && <div className="field"><label htmlFor="ap-bw">Where they’re kept</label><input id="ap-bw" value={f.bankDetailsWhere} maxLength={300} onChange={e => set({ bankDetailsWhere: e.target.value })} placeholder="e.g. on the invoice, Box › Properties › Vendors" />
            <p className="help">Don’t type account numbers here; say where they are.</p></div>}
        </>}
      </div>
      <p className="muted" style={{ fontSize: 12 }}>Saved with this vendor, so their next bill fills it in.</p>
      <h4>Invoice</h4>
      <div className="fgrid">
        <div className="field full"><label htmlFor="ap-link">Link to the invoice</label><input id="ap-link" type="url" value={f.invoiceLink} onChange={e => set({ invoiceLink: e.target.value })} placeholder="https://…" /></div>
      </div>
      {files.map(fl => <div key={fl.id} className="toolbar" style={{ gap: 8 }}><a href={`/api/payables/${bill!.id}/files/${fl.id}`} target="_blank" rel="noreferrer">{fl.fileName}</a><button className="btn sm ghost" onClick={() => removeFile(fl)}>Remove</button></div>)}
      {pending.map((p, i) => <div key={i} className="muted">{p.name} (uploads when you save) <button className="btn sm ghost" onClick={() => setPending(x => x.filter((_, j) => j !== i))}>Remove</button></div>)}
      <label className="btn sm" style={{ cursor: 'pointer' }}>Upload invoice<input type="file" className="sr" accept="application/pdf,image/png,image/jpeg,image/webp,image/heic" multiple
        onChange={e => { setPending(x => [...x, ...[...(e.target.files ?? [])]].slice(0, 5 - files.length)); e.target.value = ''; }} /></label>
      <span className="muted" style={{ fontSize: 12, marginLeft: 8 }}>PDF or photo, up to 8 MB each, 5 per bill.</span>
      <h4>Status</h4>
      <div className="fgrid">
        <div className="field"><label htmlFor="ap-st">Status</label><select id="ap-st" value={f.status} onChange={e => set({ status: e.target.value as Bill['status'], paidDate: e.target.value === 'Paid' && !f.paidDate ? businessToday() : f.paidDate })}>
          <option>Unpaid</option><option>Paid</option><option value="Void">Void (entered by mistake or cancelled)</option></select></div>
        {f.status === 'Paid' && <div className="field"><label htmlFor="ap-pd">Paid on</label><input id="ap-pd" type="date" value={f.paidDate} onChange={e => set({ paidDate: e.target.value })} /></div>}
        <div className="field full"><label htmlFor="ap-cm">Comments</label><textarea id="ap-cm" rows={3} value={f.comments} maxLength={4000} onChange={e => set({ comments: e.target.value })} /></div>
      </div>
      <p className="muted" style={{ fontSize: 12 }}>Entered by {bill ? bill.enteredByName ?? '—' : me.name}{bill?.updatedByName && bill.updatedByName !== bill.enteredByName ? `; last changed by ${bill.updatedByName}` : ''}.</p>
      {err && <p className="err" role="alert">{err}</p>}
    </Modal>
  );
}
