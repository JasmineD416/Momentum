import { useRef, useState } from 'react';
import { api } from '../api';
import { businessToday, fmtDate, money } from '../format';
import { href } from '../router';
import { isAdmin, memberOptions, useSession, isOwner } from '../session';
import { Confirm, DataTable, FormModal, Loaded, Modal, PageHead, Pill, useLoad, useToast, type Field, type Values } from '../ui';

/** JD Law master file chart: every file, grouped as the firm's spreadsheet was, with litigation steps, next action, deadline and fees. */

const SECTIONS = [['active', 'Active'], ['closed', 'Settled – Closed'], ['transferred', 'Transferred'], ['intake', 'Verify – Intake']] as const;
type SectionId = (typeof SECTIONS)[number][0];
const sectionName = (s: string) => SECTIONS.find(([id]) => id === s)?.[1] ?? s;

type Row = { number?: number | null;
  id: string; section: SectionId; clientMatter: string; referral: string; fileType: string; jurisdiction: string; fileNumber: string; lossDate: string;
  das: string; claimIssued: string; defence: string; discovery: string; mediation: string; pretrial: string; status: string; nextAction: string;
  ownerId: string | null; ownerName: string | null; nextDeadline: string; payer: string; currency: 'CAD' | 'USD';
  feesCents: number | null; taxCents: number | null; paymentsCents: number | null; outstandingCents: number | null;
  feeTerms: string; verification: 'Review' | 'Verified'; boxLink: string; emailLink: string; outcome?: string; outcomeDate?: string; clientId: string | null; rev: number;
};
type List = { rows: Row[]; counts: Record<SectionId, number>; owing: { CAD: number; USD: number } };

const KEYS = ['section', 'clientMatter', 'referral', 'fileType', 'jurisdiction', 'fileNumber', 'lossDate', 'das', 'claimIssued', 'defence', 'discovery', 'mediation', 'pretrial', 'status', 'nextAction', 'ownerId', 'nextDeadline', 'payer', 'currency', 'feesCents', 'taxCents', 'paymentsCents', 'feeTerms', 'verification', 'boxLink', 'emailLink', 'outcome', 'outcomeDate'] as const;

function RowForm({ row, section, onClose, onSaved }: { row?: Row; section: SectionId; onClose: () => void; onSaved: () => void }) {
  const { members, me } = useSession();
  const toast = useToast();
  const [removing, setRemoving] = useState(false);
  // Only lawyers own files (People › Edit › Lawyer).
  const staff = memberOptions(members.filter(m => m.lawyer), 'jdco');
  if (row?.ownerId && !staff.some(([id]) => id === row.ownerId)) staff.push([row.ownerId, `${row.ownerName ?? 'Former staff'} (not a lawyer)`]);
  const fields: Field[] = [
    { k: 'h1', l: 'File', t: 'h' },
    { k: 'clientMatter', l: 'Client / matter', req: true, full: true, help: 'Last name, first name, as in the chart.' },
    { k: 'fileNumber', l: 'File no.' }, { k: 'section', l: 'Chart section', t: 'select', blank: false, o: SECTIONS.map(([id, n]) => [id, n] as [string, string]) },
    { k: 'outcome', l: 'How the file closed', t: 'select', o: ['Settled', 'Closed without monetary settlement'], help: 'Needed for Settled – Closed files. A dismissal without costs is "Closed without monetary settlement". Counts on the PNC dashboard.' },
    { k: 'outcomeDate', l: 'Closed / transferred on', t: 'date', help: 'For Settled – Closed and Transferred files. Left empty, today is used.' },
    { k: 'fileType', l: 'File type' }, { k: 'jurisdiction', l: 'Jurisdiction (Province/State)' },
    { k: 'referral', l: 'Referral' }, { k: 'lossDate', l: 'Date of loss', help: 'A date, or text such as “Sept 2022 onward”.' },
    { k: 'h2', l: 'Litigation steps', t: 'h' },
    { k: 'das', l: 'Notice' }, { k: 'claimIssued', l: 'Claim issued / served' }, { k: 'defence', l: 'Defence received' },
    { k: 'discovery', l: 'Discovery' }, { k: 'mediation', l: 'Mediation' }, { k: 'pretrial', l: 'TR / pretrial' },
    { k: 'h3', l: 'Status and next steps', t: 'h' },
    { k: 'status', l: 'Status', full: true }, { k: 'nextAction', l: 'Next action / comments', t: 'textarea', rows: 4 },
    { k: 'ownerId', l: 'Owner', t: 'select', o: staff, help: 'Lawyers only. Jasmine marks who is a lawyer in People.' }, { k: 'nextDeadline', l: 'Next deadline', t: 'date', help: 'The owner is reminded in their attention centre.' },
    { k: 'h4', l: 'Fees', t: 'h' },
    { k: 'payer', l: 'Receiving firm / payer' }, { k: 'currency', l: 'Currency', t: 'select', blank: false, o: ['CAD', 'USD'] },
    { k: 'feesCents', l: 'Legal fees billed', t: 'money', nullable: true }, { k: 'taxCents', l: 'HST / GST billed', t: 'money', nullable: true },
    { k: 'paymentsCents', l: 'Payments against fees + tax', t: 'money', nullable: true }, { k: 'feeTerms', l: 'Fee entitlement / terms' },
    { k: 'h5', l: 'Verification and sources', t: 'h' },
    { k: 'verification', l: 'Verification', t: 'select', blank: false, o: ['Review', 'Verified'] },
    { k: 'boxLink', l: 'Source / Box link', t: 'url', full: true }, { k: 'emailLink', l: 'Email / secondary source link', t: 'url', full: true },
  ];
  const initial: Values = row ? { ...row } : { section, currency: 'CAD', verification: 'Review' };
  return (
    <>
      <FormModal title={row ? `Edit: ${row.clientMatter}` : 'Add file'} fields={fields} initial={initial} onClose={onClose}
        live={v => {
          const any = [v.feesCents, v.taxCents, v.paymentsCents].some(x => x !== '' && x != null);
          if (!any) return null;
          const n = (x: unknown) => Math.round(Number(String(x ?? '').replace(/[$,\s]/g, '') || 0) * 100);
          const out = n(v.feesCents) + n(v.taxCents) - n(v.paymentsCents);
          return Number.isNaN(out) ? null : <p className="note">Outstanding fees + tax: <b>{money(out, String(v.currency || 'CAD'))}</b></p>;
        }}
        note={row && isOwner(me) ? <button type="button" className="btn sm danger-ghost" onClick={() => setRemoving(true)}>Delete permanently</button> : undefined}
        onSubmit={async v => {
          const payload: Record<string, unknown> = {};
          for (const k of KEYS) payload[k] = k.endsWith('Cents') ? v[k] ?? null : k === 'ownerId' ? v[k] || null : v[k] ?? '';
          if (row) await api.patch(`/api/file-chart/${row.id}`, { ...payload, rev: row.rev });
          else await api.post('/api/file-chart', payload);
          toast('File chart saved.'); onSaved();
        }} />
      {removing && row && <DeleteRow row={row} onClose={() => setRemoving(false)} onDone={() => { onSaved(); onClose(); }} />}
    </>
  );
}

type Preview = { committed: boolean; newCount: number; bySection: Record<SectionId, number>; ignoredSheets: string[]; duplicates: { sheet: string; line: number; name: string }[]; errors: { sheet: string; line: number; message: string }[]; notes: { sheet: string; line: number; name: string; message: string }[] };

function ImportChart({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null), [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const check = async (f: File) => {
    setFile(f); setPreview(null); setErr(''); setBusy(true);
    try { setPreview(await api.upload<Preview>('/api/file-chart/import', f)); } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const commit = async () => {
    setBusy(true); setErr('');
    try { const r = await api.upload<Preview>('/api/file-chart/import?commit=1', file!); toast(`${r.newCount} file${r.newCount === 1 ? '' : 's'} added to the chart.`); onDone(); onClose(); }
    catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  return (
    <Modal title="Import the file chart from Excel" onClose={onClose} size="narrow" footer={<>
      <button className="btn ghost" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy || !preview?.newCount} onClick={commit}>{busy && preview ? 'Importing…' : preview ? `Import ${preview.newCount} file${preview.newCount === 1 ? '' : 's'}` : 'Import'}</button></>}>
      <p className="muted" style={{ marginTop: 0 }}>Choose the chart workbook (.xlsx). Rows are read from the sheets named Active, Settled – Closed, Transferred and Verify – Intake. Files already in the chart (same file number and file type, or same client / matter and file type when there is no number) are skipped, so importing again is safe.</p>
      <input ref={input} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={e => e.target.files?.[0] && check(e.target.files[0])} />
      {busy && !preview && <p className="muted">Reading the workbook…</p>}
      {preview && <div style={{ marginTop: 12 }}>
        <p style={{ margin: '0 0 6px' }}><b>{preview.newCount}</b> new file{preview.newCount === 1 ? '' : 's'} to add: {SECTIONS.map(([id, n]) => `${n} ${preview.bySection[id]}`).join(' · ')}</p>
        {preview.duplicates.length > 0 && <details><summary>{preview.duplicates.length} already in the chart (skipped)</summary><ul>{preview.duplicates.map(d => <li key={`${d.sheet}${d.line}`}>{d.sheet}, row {d.line}: {d.name}</li>)}</ul></details>}
        {preview.notes.length > 0 && <details open><summary>{preview.notes.length} to check after import</summary><ul>{preview.notes.map(d => <li key={`${d.sheet}${d.line}`}>{d.sheet}, row {d.line}, {d.name}: {d.message}</li>)}</ul></details>}
        {preview.errors.length > 0 && <details open><summary style={{ color: 'var(--bad)' }}>{preview.errors.length} row{preview.errors.length === 1 ? '' : 's'} can’t be imported</summary><ul>{preview.errors.map(d => <li key={`${d.sheet}${d.line}`}>{d.sheet}, row {d.line}: {d.message}</li>)}</ul></details>}
        {preview.ignoredSheets.length > 0 && <p className="note">Sheets not read: {preview.ignoredSheets.join(', ')}.</p>}
      </div>}
      {err && <p className="err" role="alert">{err}</p>}
    </Modal>
  );
}

const step = (label: string, v: string) => (v ? <div><span className="muted">{label}:</span> {v}</div> : null);

function DeleteRow({ row, onClose, onDone }: { row: Row; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  return <Confirm title="Delete this file from the chart?" label="Delete" onClose={onClose}
    text={<>“{row.clientMatter}” will be deleted from the file chart. This can’t be undone. To keep it on record, move it to Settled – Closed or Transferred instead.</>}
    onConfirm={async () => { await api.post(`/api/file-chart/${row.id}/delete`); toast('Deleted from the file chart.'); onDone(); }} />;
}

export function FileChart() {
  const { me } = useSession();
  const toast = useToast();
  const [section, setSection] = useState<SectionId | 'all'>('active');
  const list = useLoad(() => api.get<List>(`/api/file-chart?section=${section}`), [section]);
  const [editing, setEditing] = useState<Row | 'new' | null>(null), [importing, setImporting] = useState(false), [deleting, setDeleting] = useState<Row | null>(null);
  const today = businessToday();
  const admin = isAdmin(me);
  return (
    <>
      <PageHead title="File chart" sub="JD Law master file chart: every file, its litigation steps, next action, deadline and fees."
        actions={<>
          {admin && <button className="btn" onClick={() => setImporting(true)}>Import from Excel</button>}
          {admin && <button className="btn" onClick={() => api.download('/api/file-chart/export', `file-chart-${today}.csv`).catch(e => toast((e as Error).message))}>Export</button>}
          <button className="btn primary" onClick={() => setEditing('new')}>Add file</button>
        </>} />
      <Loaded state={list}>{d => (
        <>
          <div className="tiles">
            {SECTIONS.map(([id, n]) => <button key={id} type="button" className="tile" style={{ textAlign: 'left', background: 'none', cursor: 'pointer', borderColor: section === id ? 'var(--pink)' : undefined }} onClick={() => setSection(id)}><div className="k">{n}</div><div className="v">{d.counts[id]}</div></button>)}
            <div className="tile"><div className="k">Fees + tax outstanding</div><div className="v small">{money(d.owing.CAD)}{d.owing.USD ? <div>{money(d.owing.USD, 'USD')}</div> : null}</div></div>
          </div>
          <div className="tabs">{[...SECTIONS, ['all', 'All'] as const].map(([id, n]) => <button key={id} type="button" className={id === section ? 'on' : ''} aria-pressed={id === section} onClick={() => setSection(id)}>{n}</button>)}</div>
          <DataTable rows={d.rows} rowKey={r => r.id} sort={r => r.clientMatter} empty={d.counts.active + d.counts.closed + d.counts.transferred + d.counts.intake ? 'No files in this section.' : admin ? 'The chart is empty. Use Import from Excel to bring in the existing chart, or Add file.' : 'The chart is empty.'}
            search={{ placeholder: 'Search the chart', text: r => [r.clientMatter, r.fileNumber, r.fileType, r.referral, r.status, r.nextAction, r.payer, r.ownerName].join(' ') }}
            rowClass={r => (r.nextDeadline && r.nextDeadline < today && r.section !== 'closed' ? 'overdue' : '')}
            columns={[
              { label: 'File no.', render: r => r.fileNumber || '—' },
              { label: 'Client / matter', render: r => <>
                <button type="button" className="linkish name fc-name" onClick={() => setEditing(r)}>{r.clientMatter}</button>
                <div className="muted">{[r.fileType, r.jurisdiction, r.referral && `Referral: ${r.referral}`].filter(Boolean).join(' · ')}</div>
                {section === 'all' && <Pill>{sectionName(r.section)}</Pill>}
                {r.clientId && <div><a href={href(`client/${r.clientId}`)}>Client file</a></div>}</> },
              { label: 'Date of loss', render: r => (/^\d{4}-\d{2}-\d{2}$/.test(r.lossDate) ? fmtDate(r.lossDate) : r.lossDate || '—') },
              { label: 'Litigation', render: r => <div className="fc-steps">{step('Notice', r.das)}{step('Claim', r.claimIssued)}{step('Defence', r.defence)}{step('Discovery', r.discovery)}{step('Mediation', r.mediation)}{step('TR / pretrial', r.pretrial)}{![r.das, r.claimIssued, r.defence, r.discovery, r.mediation, r.pretrial].some(Boolean) && <span className="muted">—</span>}</div> },
              { label: 'Status', render: r => <>{r.status || '—'}{r.outcome && <div className="muted" style={{ fontSize: 12 }}>{r.outcome}{r.outcomeDate ? ` · ${fmtDate(r.outcomeDate)}` : ' · date not recorded'}</div>}</> },
              { label: 'Next action / comments', render: r => <div className="fc-next">{r.nextAction || '—'}</div> },
              { label: 'Owner', render: r => r.ownerName ?? '—' },
              { label: 'Next deadline', render: r => (r.nextDeadline ? fmtDate(r.nextDeadline) : '—') },
              { label: 'Outstanding', num: true, render: r => (r.outstandingCents == null ? '—' : <>{money(r.outstandingCents, r.currency)}{r.payer && <div className="muted">{r.payer}</div>}</>) },
              { label: 'Check', render: r => <Pill cls={r.verification === 'Verified' ? 'ok' : 'warn'}>{r.verification}</Pill> },
              { label: 'Sources', render: r => <>{r.boxLink && <div><a href={r.boxLink} target="_blank" rel="noreferrer noopener">Box</a></div>}{r.emailLink && <div><a href={r.emailLink} target="_blank" rel="noreferrer noopener">Email</a></div>}{!r.boxLink && !r.emailLink && '—'}</> },
              ...(isOwner(me) ? [{ label: '', render: (r: Row) => <button type="button" className="btn sm danger-ghost" aria-label={`Delete ${r.clientMatter}`} onClick={() => setDeleting(r)}>Delete</button> }] : []),
            ]} />
        </>
      )}</Loaded>
      {editing && <RowForm row={editing === 'new' ? undefined : editing} section={section === 'all' ? 'active' : section} onClose={() => setEditing(null)} onSaved={() => list.reload()} />}
      {deleting && <DeleteRow row={deleting} onClose={() => setDeleting(null)} onDone={() => list.reload()} />}
      {importing && <ImportChart onClose={() => setImporting(false)} onDone={() => list.reload()} />}
    </>
  );
}
