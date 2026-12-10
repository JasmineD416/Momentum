import { useState } from 'react';
import { CA_JURISDICTIONS, CORP_STATUSES, jurisdictionName, TAX_DONE, TAX_FORMS, TAX_STATUSES, US_JURISDICTIONS } from '../../shared/constants';
import { api } from '../api';
import { businessToday, fmtDate, fmtDateTime, money } from '../format';
import { href } from '../router';
import { isAdmin, memberOptions, useSession } from '../session';
import { Confirm, DataTable, Empty, FormModal, Loaded, Modal, PageHead, Pill, useLoad, useToast, type Field } from '../ui';

/** Accounting › Corporations chart (Active / Inactive / Closed) and the income tax filing tracker (CRA and IRS). */

type StatusId = (typeof CORP_STATUSES)[number][0];
type Corp = {
  id: string; status: StatusId; name: string; country: 'CA' | 'US'; businessNumber: string; hasPin: boolean; jurisdiction: string; licenceName: string; licenceExpiry: string; description: string; assets: string; fiscalYearEnd: string; comments: string;
  statusDate: string; statusNote: string; openFilings: number; nextDue: string | null; rev: number;
};
const statusName = (s: string) => CORP_STATUSES.find(x => x[0] === s)?.[1] ?? s;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fyeLabel = (f: string) => (/^\d{2}-\d{2}$/.test(f) ? `${MONTHS[Number(f.slice(0, 2)) - 1]} ${Number(f.slice(3))}` : '—');
const country = (c: string) => (c === 'US' ? 'United States (IRS)' : 'Canada (CRA)');

export function Corporations() {
  const { me } = useSession();
  const toast = useToast();
  const [tab, setTab] = useState<StatusId>('active');
  const list = useLoad(() => api.get<{ corporations: Corp[]; counts: Record<StatusId, number> }>(`/api/accounting/corporations?status=${tab}`), [tab]);
  const [editing, setEditing] = useState<Corp | 'new' | null>(null), [moving, setMoving] = useState<{ c: Corp; to: StatusId } | null>(null);
  const [pin, setPin] = useState<{ c: Corp; pin: string } | null>(null), [hist, setHist] = useState<Corp | null>(null);
  const showPin = async (c: Corp) => { try { setPin({ c, pin: (await api.post<{ pin: string }>(`/api/accounting/corporations/${c.id}/pin`)).pin }); } catch (e) { toast((e as Error).message); } };
  return (
    <>
      <PageHead title="Corporations" sub="Every corporation, what it holds and when its year ends. Move one to Inactive when its asset is sold, and to Closed once the corporation is shut down."
        actions={<>{isAdmin(me) && <button className="btn" onClick={() => api.download('/api/accounting/corporations-export', `corporations-${businessToday()}.csv`).catch(e => toast((e as Error).message))}>Export</button>}
          <a className="btn" href={href('tax-filings')}>Tax filing tracker</a><button className="btn primary" onClick={() => setEditing('new')}>Add corporation</button></>} />
      <div className="tabs" role="tablist">{CORP_STATUSES.map(([id, n]) => (
        <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{n} Corps{list.data ? ` (${list.data.counts[id]})` : ''}</button>
      ))}</div>
      <Loaded state={list}>{d => (
        <DataTable rows={d.corporations} rowKey={c => c.id}
          empty={tab === 'active' ? 'No active corporations yet. Use Add corporation.' : tab === 'inactive' ? 'No inactive corporations. Move one here when its asset is sold.' : 'No closed corporations. Move one here once it’s shut down.'}
          search={{ placeholder: 'Search corporations', text: c => [c.name, c.businessNumber, c.licenceName, jurisdictionName(c.country, c.jurisdiction), c.description, c.assets, c.comments, c.statusNote].join(' ') }}
          columns={[
            { label: 'No.', num: true, render: (_c, i) => i + 1 },
            { label: 'Corporation', render: c => <><button type="button" className="linkish name fc-name" onClick={() => setEditing(c)}>{c.name}</button><div className="muted">{country(c.country)}</div>
              {c.jurisdiction && <div className="muted">Incorporated in {jurisdictionName(c.country, c.jurisdiction)}</div>}
              {c.status !== 'active' && <div className="muted">{statusName(c.status)} since {fmtDate(c.statusDate)}{c.statusNote ? `: ${c.statusNote}` : ''}</div>}</> },
            { label: 'CRA BN / EIN', render: c => c.businessNumber || '—' },
            { label: 'Business name licence', render: c => c.licenceName ? <>{c.licenceName}<div className={c.licenceExpiry && c.licenceExpiry < businessToday() ? 'bad' : 'muted'}>{c.licenceExpiry ? `${c.licenceExpiry < businessToday() ? 'Expired' : 'Expires'} ${fmtDate(c.licenceExpiry)}` : 'No expiry date'}</div></> : <span className="muted">—</span> },
            { label: 'PIN', render: c => (c.hasPin ? <button type="button" className="linkish" onClick={() => showPin(c)}>Show</button> : <span className="muted">—</span>) },
            { label: 'Description', render: c => <div className="fc-next">{c.description || '—'}</div> },
            { label: 'Assets held', render: c => <div className="fc-next">{c.assets || '—'}</div> },
            { label: 'Fiscal year end', render: c => fyeLabel(c.fiscalYearEnd) },
            { label: 'Comments', render: c => <div className="fc-next">{c.comments || '—'}</div> },
            { label: 'Tax filings', render: c => (c.openFilings ? <a href={href('tax-filings')}>{c.openFilings} open{c.nextDue ? `, next due ${fmtDate(c.nextDue)}` : ''}</a> : <span className="muted">—</span>) },
            { label: '', render: c => <div className="row" style={{ flexWrap: 'nowrap' }}>
              {CORP_STATUSES.filter(([id]) => id !== c.status).map(([id, n]) => <button key={id} type="button" className="btn sm" onClick={() => setMoving({ c, to: id })}>Move to {n}</button>)}
              <button type="button" className="btn sm ghost" onClick={() => setHist(c)}>History</button></div> },
          ]} />
      )}</Loaded>
      {editing && <CorpForm corp={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} onSaved={() => list.reload()} />}
      {moving && <FormModal title={`Move ${moving.c.name} to ${statusName(moving.to)}`} size="narrow" submitLabel={`Move to ${statusName(moving.to)}`} onClose={() => setMoving(null)}
        initial={{ date: businessToday(), note: '' }}
        intro={<p className="note" style={{ marginTop: 0 }}>{moving.to === 'inactive' ? 'For a corporation whose asset has been sold. Its tax filings still show on the tracker until it’s closed.'
          : moving.to === 'closed' ? 'For a corporation that has been shut down. Remember its final return on the tax filing tracker.' : 'Back to the active chart.'}</p>}
        fields={moving.to === 'active' ? [] : [{ k: 'date', l: moving.to === 'inactive' ? 'Date the asset was sold' : 'Date the corporation was closed', t: 'date' },
          { k: 'note', l: moving.to === 'inactive' ? 'What was sold' : 'Note', t: 'textarea', rows: 2 }]}
        onSubmit={async v => { await api.post(`/api/accounting/corporations/${moving.c.id}/status`, { rev: moving.c.rev, status: moving.to, date: v.date || '', note: v.note ?? '' }); toast(`Moved to ${statusName(moving.to)}.`); list.reload(); }} />}
      {pin && <Modal title={`PIN: ${pin.c.name}`} size="narrow" onClose={() => setPin(null)}><p style={{ marginTop: 0, fontSize: 22, letterSpacing: 2, fontWeight: 600 }}>{pin.pin}</p><p className="note">Each time a PIN is shown it’s recorded in the corporation’s history.</p></Modal>}
      {hist && <History corp={hist} onClose={() => setHist(null)} />}
    </>
  );
}

function History({ corp, onClose }: { corp: Corp; onClose: () => void }) {
  const h = useLoad(() => api.get<{ history: { at: string; action: string; detail: string; actorName: string | null }[] }>(`/api/accounting/corporations/${corp.id}/history`), [corp.id]);
  return <Modal title={`History: ${corp.name}`} onClose={onClose}><Loaded state={h}>{d => !d.history.length ? <Empty>No history yet.</Empty> : (
    <ul className="ps-list">{d.history.map((x, i) => <li key={i}><b>{x.action}</b>{x.detail ? `: ${x.detail}` : ''}<div className="muted">{x.actorName ?? '—'} · {fmtDateTime(x.at)}</div></li>)}</ul>
  )}</Loaded></Modal>;
}

function CorpForm({ corp, onClose, onSaved }: { corp?: Corp; onClose: () => void; onSaved: () => void }) {
  const { me } = useSession();
  const toast = useToast();
  const [removing, setRemoving] = useState(false);
  const fields: Field[] = [
    { k: 'name', l: 'Corporation', req: true, full: true }, { k: 'country', l: 'Country', t: 'select', blank: false, o: [['CA', 'Canada (files with the CRA)'], ['US', 'United States (files with the IRS)']] },
    { k: 'jurisdictionCA', l: 'Incorporated in', t: 'select', blank: 'Not recorded', o: CA_JURISDICTIONS, when: v => v.country !== 'US', help: 'The province or territory, or federally.' },
    { k: 'jurisdictionUS', l: 'Incorporated in (state)', t: 'select', blank: 'Not recorded', o: US_JURISDICTIONS, when: v => v.country === 'US' },
    { k: 'businessNumber', l: 'CRA BN / EIN', help: 'The CRA business number, or the EIN for an American corporation.' },
    { k: 'h1', l: 'Licence to carry on business under another name', t: 'h' },
    { k: 'licenceName', l: 'Licensed business name', help: 'Leave empty if it only does business under its own name.' }, { k: 'licenceExpiry', l: 'Licence expires', t: 'date' },
    { k: 'pin', l: corp?.hasPin ? 'PIN (leave empty to keep the one on file)' : 'PIN', t: 'password', help: 'Stored encrypted and shown only when someone asks to see it.' },
    ...(corp?.hasPin ? [{ k: 'clearPin', l: 'Remove the PIN on file', t: 'check', cl: 'Remove it' } as Field] : []),
    { k: 'fyeMonth', l: 'Fiscal year end: month', t: 'select', o: MONTHS.map((m, i) => [String(i + 1).padStart(2, '0'), m] as [string, string]) },
    { k: 'fyeDay', l: 'Fiscal year end: day', t: 'number' },
    { k: 'description', l: 'Description', t: 'textarea', rows: 2 }, { k: 'assets', l: 'Assets held', t: 'textarea', rows: 2 }, { k: 'comments', l: 'Comments', t: 'textarea', rows: 3 },
  ];
  const initial = corp ? { ...corp, jurisdictionCA: corp.country === 'US' ? '' : corp.jurisdiction, jurisdictionUS: corp.country === 'US' ? corp.jurisdiction : '', pin: '', fyeMonth: corp.fiscalYearEnd.slice(0, 2), fyeDay: corp.fiscalYearEnd ? String(Number(corp.fiscalYearEnd.slice(3))) : '' } : { country: 'CA', fyeMonth: '12', fyeDay: '31' };
  return (
    <>
      <FormModal title={corp ? `Edit: ${corp.name}` : 'Add corporation'} fields={fields} initial={initial} onClose={onClose}
        note={corp && isAdmin(me) ? <button type="button" className="btn sm ghost" style={{ color: 'var(--bad)' }} onClick={() => setRemoving(true)}>Remove corporation</button> : undefined}
        onSubmit={async v => {
          const day = Number(v.fyeDay);
          if ((v.fyeMonth && !v.fyeDay) || (!v.fyeMonth && v.fyeDay) || (v.fyeDay && !(day >= 1 && day <= 31))) throw new Error('Give the fiscal year end as a month and a day (1–31).');
          const juris = (v.country === 'US' ? v.jurisdictionUS : v.jurisdictionCA) ?? '';
          const payload: Record<string, unknown> = { name: v.name, country: v.country, jurisdiction: juris, licenceName: (v.licenceName ?? '').trim(), licenceExpiry: v.licenceName ? v.licenceExpiry ?? '' : '', businessNumber: v.businessNumber ?? '', description: v.description ?? '', assets: v.assets ?? '', comments: v.comments ?? '',
            fiscalYearEnd: v.fyeMonth && v.fyeDay ? `${v.fyeMonth}-${String(day).padStart(2, '0')}` : '' };
          if (v.clearPin) payload.pin = ''; else if (v.pin) payload.pin = v.pin;
          if (corp) await api.patch(`/api/accounting/corporations/${corp.id}`, { ...payload, rev: corp.rev });
          else await api.post('/api/accounting/corporations', payload);
          toast('Corporation saved.'); onSaved();
        }} />
      {removing && corp && <Confirm title="Remove this corporation?" label="Remove" onClose={() => setRemoving(false)}
        text={<>“{corp.name}” will be deleted. Only use this for an entry made by mistake; to keep its record, move it to Closed instead.</>}
        onConfirm={async () => { await api.post(`/api/accounting/corporations/${corp.id}/delete`); toast('Corporation removed.'); onSaved(); onClose(); }} />}
    </>
  );
}

/* ---------------- Income tax filing tracker ---------------- */
type Filing = {
  id: string; corporationId: string; corporationName: string; corporationStatus: StatusId; country: string; authority: 'CRA' | 'IRS'; yearEnd: string; form: string; status: string;
  ownerId: string | null; ownerName: string | null; preparer: string; dueDate: string; paymentDue: string; extendedTo: string; filedOn: string; confirmation: string; currency: string;
  amountCents: number | null; paidOn: string; assessedOn: string; notes: string; rev: number;
};
const effectiveDue = (f: Filing) => f.extendedTo || f.dueDate;
const STATUS_CLS: Record<string, string> = { 'Not started': '', 'Gathering records': 'info', 'With accountant': 'info', 'Ready for review': 'pink', 'Extension filed': 'warn', Filed: 'ok', Assessed: 'ok', 'Not required': '' };

export function TaxFilings() {
  const { members } = useSession();
  const toast = useToast();
  const [authority, setAuthority] = useState<'' | 'CRA' | 'IRS'>('');
  const [showDone, setShowDone] = useState(false);
  const list = useLoad(() => api.get<{ filings: Filing[]; today: string }>(`/api/accounting/tax-filings${authority ? `?authority=${authority}` : ''}`), [authority]);
  const corps = useLoad(() => api.get<{ corporations: Corp[] }>('/api/accounting/corporations?status=all'), []);
  const [editing, setEditing] = useState<Filing | 'new' | null>(null), [removing, setRemoving] = useState<Filing | null>(null);
  const staff = memberOptions(members, 'accounting');
  return (
    <>
      <PageHead title="Tax filing tracker" sub="Income tax returns: CRA for the Canadian corporations, IRS for the American ones. Deadlines are filled in from the year end; always check them against your accountant’s."
        actions={<><a className="btn" href={href('corporations')}>Corporations</a>
          <button className="btn" onClick={async () => { try { const r = await api.post<{ added: number; skipped: string[] }>('/api/accounting/tax-filings/generate'); toast(`${r.added} return${r.added === 1 ? '' : 's'} added.${r.skipped.length ? ` No fiscal year end for: ${r.skipped.join(', ')}.` : ''}`); list.reload(); } catch (e) { toast((e as Error).message); } }}>Add this year’s returns</button>
          <button className="btn primary" onClick={() => setEditing('new')}>Add filing</button></>} />
      <div className="tabs">{([['', 'All'], ['CRA', 'CRA (Canada)'], ['IRS', 'IRS (United States)']] as const).map(([id, n]) => (
        <button key={id} type="button" className={authority === id ? 'on' : ''} aria-pressed={authority === id} onClick={() => setAuthority(id)}>{n}</button>
      ))}</div>
      <Loaded state={list}>{d => {
        const open = d.filings.filter(f => !TAX_DONE.includes(f.status));
        const rows = showDone ? d.filings : open;
        const overdue = open.filter(f => effectiveDue(f) && effectiveDue(f) < d.today);
        const soon = open.filter(f => effectiveDue(f) && effectiveDue(f) >= d.today && effectiveDue(f) <= new Date(Date.parse(d.today) + 30 * 86400000).toISOString().slice(0, 10));
        return (
          <>
            <div className="tiles">
              <div className="tile"><div className="k">Open returns</div><div className="v">{open.length}</div></div>
              <div className="tile"><div className="k">Due in the next 30 days</div><div className="v">{soon.length}</div></div>
              <div className="tile" style={overdue.length ? { borderColor: 'var(--bad)' } : undefined}><div className="k">Overdue</div><div className="v" style={overdue.length ? { color: 'var(--bad)' } : undefined}>{overdue.length}</div></div>
              <div className="tile"><div className="k">Filed, waiting for assessment</div><div className="v">{d.filings.filter(f => f.status === 'Filed').length}</div></div>
            </div>
            <p><label className="chk"><input type="checkbox" checked={showDone} onChange={e => setShowDone(e.target.checked)} /> Show filed, assessed and not-required returns</label></p>
            <DataTable rows={rows} rowKey={f => f.id}
              empty={d.filings.length ? 'Every return here is filed. Tick the box above to see them.' : 'No returns yet. Add your corporations with their fiscal year ends, then use Add this year’s returns.'}
              search={{ placeholder: 'Search filings', text: f => [f.corporationName, f.form, f.status, f.ownerName, f.preparer, f.confirmation, f.notes].join(' ') }}
              rowClass={f => (!TAX_DONE.includes(f.status) && effectiveDue(f) && effectiveDue(f) < d.today ? 'overdue' : '')}
              columns={[
                { label: 'Corporation', render: f => <><button type="button" className="linkish name fc-name" onClick={() => setEditing(f)}>{f.corporationName}</button>{f.corporationStatus !== 'active' && <div className="muted">{statusName(f.corporationStatus)} corp</div>}</> },
                { label: 'Agency', render: f => <Pill cls={f.authority === 'IRS' ? 'info' : 'pink'}>{f.authority}</Pill> },
                { label: 'Return', render: f => f.form },
                { label: 'Year ending', render: f => fmtDate(f.yearEnd) },
                { label: 'Filing due', render: f => <>{fmtDate(effectiveDue(f))}{f.extendedTo && <div className="muted">extended (was {fmtDate(f.dueDate)})</div>}</> },
                { label: 'Payment due', render: f => (f.paymentDue ? fmtDate(f.paymentDue) : '—') },
                { label: 'Status', render: f => <Pill cls={STATUS_CLS[f.status] ?? ''}>{f.status}</Pill> },
                { label: 'Responsible', render: f => <>{f.ownerName ?? <span className="muted">—</span>}{f.preparer && <div className="muted">{f.preparer}</div>}</> },
                { label: 'Owing / refund', num: true, render: f => (f.amountCents == null ? '—' : <>{money(Math.abs(f.amountCents), f.currency)}{f.amountCents < 0 && <div className="muted">refund</div>}{f.paidOn && <div className="muted">paid {fmtDate(f.paidOn)}</div>}</>) },
                { label: 'Filed', render: f => (f.filedOn ? <>{fmtDate(f.filedOn)}{f.confirmation && <div className="muted">{f.confirmation}</div>}{f.assessedOn && <div className="muted">assessed {fmtDate(f.assessedOn)}</div>}</> : '—') },
              ]} />
          </>
        );
      }}</Loaded>
      {editing && <FilingForm filing={editing === 'new' ? undefined : editing} corps={corps.data?.corporations ?? []} staff={staff} onClose={() => setEditing(null)} onSaved={() => list.reload()}
        onRemove={editing !== 'new' ? () => setRemoving(editing) : undefined} />}
      {removing && <Confirm title="Remove this filing?" label="Remove" onClose={() => setRemoving(null)} text={<>The {removing.authority} {removing.form} for {removing.corporationName} (year ending {fmtDate(removing.yearEnd)}) will be deleted. Use this only for an entry made by mistake.</>}
        onConfirm={async () => { await api.post(`/api/accounting/tax-filings/${removing.id}/delete`); toast('Filing removed.'); list.reload(); }} />}
    </>
  );
}

function FilingForm({ filing, corps, staff, onClose, onSaved, onRemove }: { filing?: Filing; corps: Corp[]; staff: [string, string][]; onClose: () => void; onSaved: () => void; onRemove?: () => void }) {
  const { me } = useSession();
  const toast = useToast();
  if (filing?.ownerId && !staff.some(([id]) => id === filing.ownerId)) staff = [...staff, [filing.ownerId, `${filing.ownerName ?? 'Former staff'} (access off)`]];
  const auth = (v: Record<string, any>) => (filing ? filing.authority : corps.find(c => c.id === v.corporationId)?.country === 'US' ? 'IRS' : 'CRA');
  const fields: Field[] = [
    ...(filing ? [] : [{ k: 'corporationId', l: 'Corporation', t: 'select', req: true, full: true, o: corps.map(c => [c.id, `${c.name} (${c.country === 'US' ? 'IRS' : 'CRA'}${c.status !== 'active' ? `, ${statusName(c.status)}` : ''})`] as [string, string]) } as Field,
      { k: 'yearEnd', l: 'Fiscal year ending', t: 'date', req: true } as Field]),
    { k: 'form', l: 'Return', help: 'e.g. T2 for the CRA, 1120 for the IRS.' },
    { k: 'formPick', l: 'Common returns', t: 'select', blank: 'Choose to fill in…', o: [...TAX_FORMS.CRA.map(f => [f, `CRA: ${f}`] as [string, string]), ...TAX_FORMS.IRS.map(f => [f, `IRS: ${f}`] as [string, string])] },
    { k: 'status', l: 'Status', t: 'select', blank: false, o: TAX_STATUSES }, { k: 'ownerId', l: 'Responsible', t: 'select', o: staff },
    { k: 'preparer', l: 'Accountant / preparer' },
    { k: 'h1', l: 'Deadlines', t: 'h' },
    { k: 'dueDate', l: 'Filing due', t: 'date', help: filing ? undefined : 'Leave empty to use the usual deadline for the year end.' }, { k: 'paymentDue', l: 'Balance owing due', t: 'date' },
    { k: 'extendedTo', l: 'Extended to', t: 'date', help: 'If an extension was filed (e.g. IRS Form 7004).' },
    { k: 'h2', l: 'Filing and assessment', t: 'h' },
    { k: 'filedOn', l: 'Filed on', t: 'date' }, { k: 'confirmation', l: 'Confirmation number' },
    { k: 'amountCents', l: 'Balance owing (negative for a refund)', t: 'money', nullable: true }, { k: 'paidOn', l: 'Paid on', t: 'date' },
    { k: 'assessedOn', l: 'Notice of assessment / acceptance received', t: 'date' }, { k: 'notes', l: 'Notes', t: 'textarea', rows: 3 },
  ];
  return (
    <FormModal title={filing ? `${filing.corporationName}: ${filing.authority} ${filing.form}` : 'Add filing'} fields={fields} onClose={onClose}
      initial={filing ? { ...filing, ownerId: filing.ownerId ?? '' } : { status: 'Not started', form: '' }}
      live={v => (v.formPick && v.formPick !== v.form ? <p className="note">Return will be saved as <b>{v.formPick}</b>. {auth(v) === 'IRS' && TAX_FORMS.CRA.includes(v.formPick as never) ? 'That’s a CRA return, but this corporation files with the IRS.' : ''}</p> : null)}
      note={onRemove && isAdmin(me) ? <button type="button" className="btn sm ghost" style={{ color: 'var(--bad)' }} onClick={() => { onClose(); onRemove(); }}>Remove filing</button> : undefined}
      onSubmit={async v => {
        const form = v.formPick || v.form;
        if (!form) throw new Error('Return is required.');
        const payload = { form, status: v.status, ownerId: v.ownerId || null, preparer: v.preparer ?? '', dueDate: v.dueDate || '', paymentDue: v.paymentDue || '', extendedTo: v.extendedTo || '',
          filedOn: v.filedOn || '', confirmation: v.confirmation ?? '', amountCents: v.amountCents ?? null, paidOn: v.paidOn || '', assessedOn: v.assessedOn || '', notes: v.notes ?? '' };
        if (filing) await api.patch(`/api/accounting/tax-filings/${filing.id}`, { ...payload, rev: filing.rev });
        else await api.post('/api/accounting/tax-filings', { ...payload, corporationId: v.corporationId, yearEnd: v.yearEnd });
        toast('Filing saved.'); onSaved();
      }} />
  );
}
