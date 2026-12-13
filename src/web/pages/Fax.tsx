import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, qs } from '../api';
import { businessToday, clientName, fmtDate } from '../format';
import { go, href } from '../router';
import { isOwner, memberOptions, pickName, useSession } from '../session';
import { Confirm, DataTable, DefList, Empty, Ext, FormModal, Loaded, Modal, PageHead, Pill, useLoad, useToast, type Field } from '../ui';

/**
 * Fax Centre: send, receive, track and file faxes from the firm's fax number. Management (Jasmine and
 * administrators) and the intake staff named in Settings see every fax; other JD&Co staff see the faxes they sent,
 * drafted or were assigned. The server enforces all of this; screens only mirror it.
 */

type Meta = { role: 'management' | 'intake' | 'staff'; unread: number; faxNumber: string; provider: string | null; providerReady: boolean; simulated: boolean; boxConnected: boolean };
type FaxRow = {
  id: string; refNo: number; direction: 'in' | 'out'; status: string; fromNumber: string; toNumber: string; organization: string; attention: string; subject: string; pages: number; pagesSent: number | null;
  urgent: number; matterId: string | null; senderId: string | null; assignedId: string | null; readAt: string | null; assignedAt: string | null; processedAt: string | null; boxStatus: string;
  failureCategory: string; failureReason: string; attempts: number; nextRetryAt: string | null; deadline: string; escalatedAt: string | null; resolvedAt: string | null; legalHold: number;
  createdBy: string | null; submittedAt: string | null; completedAt: string | null; receivedAt: string | null; createdAt: string; at: string; fileNumber: string | null; clientLast: string | null; clientFirst: string | null;
  senderName: string | null; assignedName: string | null; scheduledAt: string | null;
};
type Doc = { id: string; kind: string; position: number; fileName: string; size: number; pages: number; sourcePages: number; sourceType: string; pageOps: string | null; scanStatus: string; scanDetail: string; sha256: string; createdAt: string };
const FaxPageEditor = lazy(() => import('./FaxPages'));
type Detail = {
  fax: FaxRow & { message: string; coverSheet: boolean; contactId: string | null; notes: string; finalHash: string; provider: string; providerRef: string | null; boxLink: string; boxError: string; resolvedNote: string; rev: number;
    failureLabel: string; failureAction: string; boxNames: { doc: string; confirmation: string } };
  contact: Contact | null; documents: Doc[];
  attempts: { id: string; attempt: number; providerRef: string | null; status: string; failureReason: string; pagesSent: number | null; durationSecs: number | null; startedAt: string | null; completedAt: string | null; submittedAt: string; requestedName: string | null }[];
  events: { eventType: string; eventId: string; occurredAt: string | null; receivedAt: string; processedAt: string | null; error: string }[];
  assignments: { id: string; assignedName: string | null; byName: string | null; fileNumber: string | null; note: string; createdAt: string }[];
  log: { seq: number; at: string; action: string; detail: string; actorName: string | null }[];
  can: { editDraft: boolean; assign: boolean; file: boolean; retry: boolean; process: boolean; legalHold: boolean; delete: boolean };
};
type Contact = { id: string; number: number | null; organization: string; contact: string; department: string; fax: string; altFax: string; phone: string; email: string; category: string; jurisdiction: string; lastVerified: string; notes: string; createdByName: string | null; faxCount: number; rev: number };
type MatterLite = { id: string; fileNumber: string; status: string; lastName: string; firstName: string };

/* ---------------- Small helpers ---------------- */
const ref = (n: number) => String(n).padStart(6, '0');
export const faxNumber = (e164?: string | null) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 ?? ''); return m ? `${m[1]}-${m[2]}-${m[3]}` : e164 || '—'; };
/** Toronto time, whatever the computer's own time zone. */
export const fmtToronto = (iso?: string | null) => (iso ? new Date(iso).toLocaleString('en-CA', { timeZone: 'America/Toronto', dateStyle: 'medium', timeStyle: 'short' }) : '—');
const FAX_STATUS: Record<string, string> = { Draft: 'warn', Queued: 'info', Sending: 'info', Retrying: 'warn', Delivered: 'ok', Failed: 'bad', Unknown: 'warn', Cancelled: '', Received: 'pink' };
export const FaxStatus = ({ f }: { f: Pick<FaxRow, 'status' | 'direction' | 'processedAt' | 'assignedId' | 'resolvedAt'> & { scheduledAt?: string | null } }) => {
  if (f.status === 'Queued' && f.scheduledAt && f.scheduledAt > new Date().toISOString()) return <Pill cls="info">Scheduled</Pill>;
  if (f.direction === 'in') return f.processedAt ? <Pill cls="ok">Processed</Pill> : f.assignedId ? <Pill cls="info">Assigned</Pill> : <Pill cls="pink">Unassigned</Pill>;
  return <><Pill cls={FAX_STATUS[f.status] ?? ''}>{f.status}</Pill>{f.resolvedAt && (f.status === 'Failed' || f.status === 'Unknown') ? <> <Pill>Resolved</Pill></> : null}</>;
};
const useMeta = () => useLoad(() => api.get<Meta>('/api/fax/meta'), []);
const party = (f: FaxRow) => (f.direction === 'in' ? f.fromNumber : f.toNumber);
const matterLabel = (f: { fileNumber: string | null; clientLast?: string | null; clientFirst?: string | null }) =>
  f.fileNumber ? <>{f.fileNumber}{f.clientLast ? <div className="muted">{clientName({ lastName: f.clientLast ?? '', firstName: f.clientFirst ?? '' })}</div> : null}</> : <span className="muted">—</span>;

export const PrinterIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="square" aria-hidden="true">
    <path d="M6 9V3h12v6" /><rect x="3" y="9" width="18" height="8" /><path d="M6 14h12v7H6z" /><path d="M17.5 12h.01" />
  </svg>
);

function NotConnected({ meta }: { meta: Meta }) {
  if (meta.providerReady) return meta.simulated ? <p className="note fax-banner">Development mode: faxes go to a <strong>simulated carrier</strong>, not the phone network. Numbers ending 0001 are busy, 0002 not in service, 0003 no answer, 0004 partial, 0005 never report back.</p> : null;
  return <p className="note fax-banner warn">Fax Centre isn’t connected to the carrier yet{meta.role === 'management' ? '. See Fax Centre › Settings for what’s missing.' : ', so faxes can be drafted but not sent. Management is setting it up.'}</p>;
}

/* ---------------- Overview ---------------- */
export function FaxOverview() {
  const meta = useMeta();
  const d = useLoad(() => api.get<{ counts: Record<string, number>; recent: FaxRow[]; spend: { month: string; pages: number; usd: number } | null }>('/api/fax/dashboard'), []);
  const today = businessToday();
  return (
    <>
      <PageHead title="Fax Centre" sub={meta.data?.faxNumber ? <>Firm fax number <strong>{faxNumber(meta.data.faxNumber)}</strong>. Times are Toronto time.</> : 'Send, receive, track and file faxes.'}
        actions={<a className="btn primary" href={href('fax-send')}>Send new fax</a>} />
      {meta.data && <NotConnected meta={meta.data} />}
      <Loaded state={d}>{({ counts: n, recent, spend }) => (
        <>
          <div className="tiles fax-tiles">
            <Tile k="Received today" v={n.receivedToday} to={`fax-list/inbox/today`} />
            <Tile k="Sent today (delivered)" v={n.sentToday} to={`fax-list/sent/delivered-today`} />
            <Tile k="Unread" v={n.unread} to="fax-list/inbox/unread" tone={n.unread ? 'info' : ''} />
            <Tile k="Unassigned" v={n.unassigned} to="fax-list/inbox/unassigned" tone={n.unassigned ? 'warn' : ''} />
            <Tile k="Pending" v={n.pending} to="fax-list/outbox" />
            <Tile k="Failed" v={n.failed} to="fax-list/failed" tone={n.failed ? 'bad' : ''} />
            {spend && <Tile k={`Usage this month`} v={`${spend.pages} pages`} to={`fax-reports`} />}
            {spend && <Tile k="Estimated cost this month" v={`US$${spend.usd.toFixed(2)}`} to={`fax-reports`} />}
          </div>
          <section className="card">
            <h3>Recent activity <a className="btn sm" href={href('fax-list/all')}>Search all faxes</a></h3>
            <FaxTable rows={recent} empty={`No faxes yet. Today is ${fmtDate(today)}.`} />
          </section>
        </>
      )}</Loaded>
    </>
  );
}
const Tile = ({ k, v, to, tone = '' }: { k: string; v: ReactNode; to: string; tone?: string }) => (
  <a className={`tile fax-tile ${tone}`} href={href(to)}><div className="k">{k}</div><div className="v">{v ?? 0}</div></a>
);

function FaxTable({ rows, empty, search = true }: { rows: FaxRow[]; empty: ReactNode; search?: boolean }) {
  return (
    <DataTable rows={rows} rowKey={f => f.id} empty={empty} rowClass={f => (f.direction === 'in' && !f.readAt ? 'unread' : '')}
      search={search ? { placeholder: 'Search reference, organization, subject, number or file', text: f => [ref(f.refNo), f.organization, f.subject, f.attention, f.fromNumber, f.toNumber, faxNumber(party(f)), f.fileNumber ?? '', f.senderName ?? '', f.assignedName ?? '', f.status].join(' ') } : undefined}
      columns={[
        { label: 'Ref.', render: f => <a className="name" href={href(f.status === 'Draft' ? `fax-send/${f.id}` : `fax/${f.id}`)}>{ref(f.refNo)}</a> },
        { label: 'Date (Toronto)', render: f => fmtToronto(f.at) },
        { label: 'In/out', render: f => <span className={`fax-dir ${f.direction}`}>{f.direction === 'in' ? 'In' : 'Out'}</span> },
        { label: 'Fax number', render: f => faxNumber(party(f)) },
        { label: 'Organization', render: f => <>{f.organization || <span className="muted">Unknown sender</span>}{f.attention && <div className="muted">Attn: {f.attention}</div>}</> },
        { label: 'Subject', render: f => <>{f.urgent ? <Pill cls="bad">Urgent</Pill> : null} {f.subject || <span className="muted">—</span>}</> },
        { label: 'Client / matter', render: f => matterLabel(f) },
        { label: 'Pages', num: true, render: f => f.pages || '—' },
        { label: 'Employee', render: f => (f.direction === 'in' ? f.assignedName : f.senderName) ?? <span className="muted">—</span> },
        { label: 'Status', render: f => <><FaxStatus f={f} />{f.boxStatus === 'Filed' && <div className="muted">Filed in Box</div>}{f.status === 'Retrying' && f.nextRetryAt && <div className="muted">Retry {fmtToronto(f.nextRetryAt)}</div>}{f.status === 'Queued' && f.scheduledAt && <div className="muted">Goes out {fmtToronto(f.scheduledAt)}</div>}</> },
        { label: '', render: f => <div className="acts-cell"><a className="btn sm" href={href(f.status === 'Draft' ? `fax-send/${f.id}` : `fax/${f.id}`)}>{f.status === 'Draft' ? 'Edit' : 'View'}</a>
          {f.status !== 'Draft' && <a className="btn sm ghost" href={`/api/faxes/${f.id}/pdf?download=1`}>Download</a>}</div> },
      ]} />
  );
}

/* ---------------- Lists ---------------- */
const BOX_TITLES: Record<string, [string, string]> = {
  inbox: ['Inbox', 'Incoming faxes. Opening a fax marks it read, not processed: assign it, file it and mark it processed when it’s dealt with.'],
  sent: ['Sent', 'Every outgoing fax with its carrier result.'],
  outbox: ['Outbox', 'Faxes scheduled, queued, being sent, or waiting for an automatic retry.'],
  failed: ['Failed', 'Faxes that weren’t delivered (or couldn’t be confirmed). They stay here until someone resolves them.'],
  drafts: ['Drafts', 'Faxes started but not sent.'],
  all: ['All faxes', 'Search every fax you can see.'],
};
const INBOX_FILTERS = [['', 'All'], ['unread', 'Unread'], ['unassigned', 'Unassigned'], ['assigned', 'Assigned'], ['processed', 'Processed'], ['filed', 'Filed']] as const;

export function FaxList({ box, preset = '' }: { box: string; preset?: string }) {
  const { me, members } = useSession();
  const meta = useMeta();
  const today = businessToday();
  const [filter, setFilter] = useState(preset === 'today' || preset === 'delivered-today' ? (preset === 'delivered-today' ? 'delivered' : '') : preset);
  const [from, setFrom] = useState(preset.endsWith('today') ? today : '');
  const [to, setTo] = useState(preset.endsWith('today') ? today : '');
  const [employee, setEmployee] = useState('');
  const [matterId, setMatterId] = useState('');
  const matters = useLoad(() => api.get<{ matters: MatterLite[] }>('/api/matters'), []);
  const list = useLoad(() => api.get<{ faxes: FaxRow[] }>(`/api/faxes${qs({ box, filter: filter || undefined, from: from || undefined, to: to || undefined, employee: employee || undefined, matterId: matterId || undefined })}`), [box, filter, from, to, employee, matterId]);
  const [title, sub] = BOX_TITLES[box] ?? BOX_TITLES.all;
  const seesAll = meta.data?.role === 'management' || meta.data?.role === 'intake';
  return (
    <>
      <PageHead title={title} sub={sub} actions={<a className="btn primary" href={href('fax-send')}>Send new fax</a>} />
      {meta.data && <NotConnected meta={meta.data} />}
      {box === 'inbox' && <div className="tabs">{INBOX_FILTERS.map(([k, l]) => <button key={k} className={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>{l}</button>)}</div>}
      <div className="toolbar">
        <label>From <input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label>To <input type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
        {seesAll && <select aria-label="Employee" value={employee} onChange={e => setEmployee(e.target.value)}><option value="">All employees</option>{memberOptions(members, 'jdco').map(([id, n]) => <option key={id} value={id}>{id === me.id ? `${n} (you)` : n}</option>)}</select>}
        <select aria-label="Matter" value={matterId} onChange={e => setMatterId(e.target.value)}><option value="">All matters</option>{(matters.data?.matters ?? []).map(m => <option key={m.id} value={m.id}>{m.fileNumber} · {clientName(m)}</option>)}</select>
        {(from || to || employee || matterId || filter) && <button className="btn sm ghost" onClick={() => { setFrom(''); setTo(''); setEmployee(''); setMatterId(''); setFilter(''); }}>Clear filters</button>}
      </div>
      <Loaded state={list}>{d => <FaxTable rows={d.faxes} empty={box === 'drafts' ? 'No drafts.' : box === 'failed' ? 'No unresolved failures.' : 'No faxes match.'} />}</Loaded>
    </>
  );
}

/* ---------------- Send ---------------- */
type Draft = { toNumber: string; organization: string; attention: string; subject: string; message: string; urgent: boolean; coverSheet: boolean; matterId: string | null; contactId: string | null; deadline: string };
const EMPTY: Draft = { toNumber: '', organization: '', attention: '', subject: '', message: '', urgent: false, coverSheet: true, matterId: null, contactId: null, deadline: '' };
type Check = { problems: string[]; pages: number; toNumber: string; toDisplay: string; matterId: string | null; matter: string; estUsd: number };

export function FaxSend({ id: initialId, matterId: presetMatter }: { id?: string; matterId?: string }) {
  const { me } = useSession();
  const toast = useToast();
  const meta = useMeta();
  const [id, setId] = useState(initialId);
  const [v, setV] = useState<Draft>({ ...EMPTY, matterId: presetMatter ?? null });
  const [rev, setRev] = useState(0);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [busy, setBusy] = useState(''), [err, setErr] = useState('');
  const [saveContact, setSaveContact] = useState(false);
  const [confirm, setConfirm] = useState<Check | null>(null);
  const [contactQ, setContactQ] = useState(''), [matterQ, setMatterQ] = useState('');
  const [pagesOf, setPagesOf] = useState<Doc | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const contacts = useLoad(() => api.get<{ contacts: Contact[] }>('/api/fax/contacts'), []);
  const matters = useLoad(() => api.get<{ matters: MatterLite[] }>('/api/matters'), []);
  const [loaded, setLoaded] = useState(!initialId);

  const load = async (fid: string) => {
    const d = await api.get<Detail>(`/api/faxes/${fid}`);
    if (d.fax.status !== 'Draft') { go(`fax/${fid}`); return; }
    const f = d.fax;
    setV({ toNumber: faxNumber(f.toNumber) === '—' ? '' : faxNumber(f.toNumber), organization: f.organization, attention: f.attention, subject: f.subject, message: f.message, urgent: !!f.urgent, coverSheet: f.coverSheet, matterId: f.matterId, contactId: f.contactId, deadline: f.deadline });
    setRev(f.rev); setDocs(d.documents.filter(x => x.kind === 'upload')); setLoaded(true);
  };
  useEffect(() => { if (initialId) load(initialId).catch(e => setErr((e as Error).message)); }, [initialId]);

  const set = <K extends keyof Draft>(k: K, val: Draft[K]) => setV(s => ({ ...s, [k]: val }));
  /** Save the draft (creating it the first time). Returns its id. */
  const save = async (): Promise<string> => {
    if (!id) {
      const r = await api.post<{ id: string }>('/api/faxes', v);
      setId(r.id); history.replaceState(null, '', `#/fax-send/${r.id}`);
      await load(r.id);
      return r.id;
    }
    await api.patch(`/api/faxes/${id}`, { ...v, rev });
    await load(id);
    return id;
  };
  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label); setErr('');
    try { await fn(); } catch (e) { setErr((e as Error).message); } finally { setBusy(''); }
  };
  const addFiles = (files: FileList | null) => run('upload', async () => {
    if (!files?.length) return;
    const fid = await save();
    for (const f of Array.from(files)) {
      try { await api.upload(`/api/faxes/${fid}/documents`, f); }
      catch (e) { toast(`${f.name}: ${(e as Error).message}`); }
    }
    await load(fid);
    if (fileInput.current) fileInput.current.value = '';
  });
  const move = (i: number, dir: -1 | 1) => run('order', async () => {
    const next = [...docs]; const [d] = next.splice(i, 1); next.splice(i + dir, 0, d);
    setDocs(next);
    await api.post(`/api/faxes/${id}/documents/order`, { ids: next.map(x => x.id) });
  });
  const review = () => run('check', async () => {
    const fid = await save();
    const c = await api.get<Check>(`/api/faxes/${fid}/check`);
    if (c.problems.length) { setErr(c.problems.join(' ')); return; }
    setConfirm(c);
  });

  const pickContact = (c: Contact) => { setV(s => ({ ...s, contactId: c.id, organization: c.organization, attention: s.attention || c.contact, toNumber: faxNumber(c.fax) })); setContactQ(''); };
  const contactHits = useMemo(() => {
    const q = contactQ.trim().toLowerCase();
    return q ? (contacts.data?.contacts ?? []).filter(c => [c.organization, c.contact, c.department, c.fax, faxNumber(c.fax), c.category].join(' ').toLowerCase().includes(q)).slice(0, 8) : [];
  }, [contactQ, contacts.data]);
  const matterHits = useMemo(() => {
    const q = matterQ.trim().toLowerCase();
    return q ? (matters.data?.matters ?? []).filter(m => [m.fileNumber, m.lastName, m.firstName].join(' ').toLowerCase().includes(q)).slice(0, 8) : [];
  }, [matterQ, matters.data]);
  const matter = (matters.data?.matters ?? []).find(m => m.id === v.matterId);
  const contact = (contacts.data?.contacts ?? []).find(c => c.id === v.contactId);
  const docPages = docs.reduce((n, d) => n + d.pages, 0);

  if (!loaded) return <p className="muted">Loading…</p>;
  return (
    <>
      <PageHead title={id ? 'Send fax · draft' : 'Send new fax'} crumb={<a href={href('fax')}>← Fax Centre</a>}
        sub="Required: recipient organization, fax number and subject. The cover sheet is added automatically and counts as a page." />
      {meta.data && <NotConnected meta={meta.data} />}
      <div className="fax-send">
        <section className="card">
          <h3>Recipient and details</h3>
          <div className="fgrid">
            <div className="field"><span className="lbl">From</span><div>{me.name} · {meta.data?.faxNumber ? faxNumber(meta.data.faxNumber) : <span className="muted">firm number not set</span>}</div></div>
            <div className="field"><label htmlFor="fx-contact">Find a saved contact</label>
              <input id="fx-contact" type="search" placeholder="Organization, person or number" value={contactQ} onChange={e => setContactQ(e.target.value)} />
              {contactHits.length > 0 && <div className="picker">{contactHits.map(c => <button type="button" key={c.id} onClick={() => pickContact(c)}><strong>{c.organization}</strong>{c.contact && ` · ${c.contact}`}<span className="muted"> {faxNumber(c.fax)}</span></button>)}</div>}
              {contact && <small>Using saved contact {contact.organization}. <button type="button" className="linkish" onClick={() => set('contactId', null)}>Clear</button></small>}
            </div>
            <Input label="Recipient organization" req value={v.organization} set={x => set('organization', x)} />
            <Input label="Attention" value={v.attention} set={x => set('attention', x)} />
            <Input label="Fax number" req value={v.toNumber} set={x => set('toNumber', x)} help="10 digits for Canada and the US (416-555-0101); other countries start with + and the country code." />
            <Input label="Subject" req value={v.subject} set={x => set('subject', x)} />
            <div className="field"><label htmlFor="fx-matter">Client / matter</label>
              {matter ? <div>{matter.fileNumber} · {clientName(matter)} <button type="button" className="linkish" onClick={() => set('matterId', null)}>Change</button></div>
                : <><input id="fx-matter" type="search" placeholder="File number or client name" value={matterQ} onChange={e => setMatterQ(e.target.value)} />
                  {matterHits.length > 0 && <div className="picker">{matterHits.map(m => <button type="button" key={m.id} onClick={() => { set('matterId', m.id); setMatterQ(''); }}><strong>{m.fileNumber}</strong> · {clientName(m)} <span className="muted">{m.status}</span></button>)}</div>}</>}
            </div>
            <div className="field"><label htmlFor="fx-deadline">Delivery deadline (optional)</label><input id="fx-deadline" type="datetime-local" value={v.deadline} onChange={e => set('deadline', e.target.value)} />
              <small>If it isn’t confirmed delivered by then (Toronto time), you and management are alerted.</small></div>
            <div className="field full"><label htmlFor="fx-msg">Cover message</label><textarea id="fx-msg" rows={4} maxLength={1500} value={v.message} onChange={e => set('message', e.target.value)} /></div>
            <div className="field"><span className="lbl">Options</span>
              <label className="chk"><input type="checkbox" checked={v.coverSheet} onChange={e => set('coverSheet', e.target.checked)} /> Include cover sheet</label>
              <label className="chk"><input type="checkbox" checked={v.urgent} onChange={e => set('urgent', e.target.checked)} /> Mark URGENT</label>
              {!v.contactId && <label className="chk"><input type="checkbox" checked={saveContact} onChange={e => setSaveContact(e.target.checked)} /> Save recipient to contacts</label>}
            </div>
          </div>
        </section>

        <section className="card">
          <h3>Documents <span className="muted" style={{ fontWeight: 400, fontSize: 13 }}>{docs.length ? `${docPages} pages${v.coverSheet ? ` + cover sheet = ${docPages + 1}` : ''}` : ''}</span></h3>
          <p className="muted" style={{ marginTop: 0 }}>PDF, Word, Excel, PowerPoint, RTF, text, TIFF, JPG or PNG from your computer, up to 20 MB each. Office and TIFF files are converted to PDF: check the preview. For a file in Box, download it, then add it here. Documents are sent in this order; use Pages to reorder, rotate or leave out pages.</p>
          {docs.length ? (
            <ol className="fax-docs">{docs.map((d, i) => (
              <li key={d.id}><span className="grow"><a href={`/api/faxes/${id}/documents/${d.id}`} target="_blank" rel="noopener">{d.fileName}</a> <span className="muted">· {d.pages} page{d.pages === 1 ? '' : 's'}{d.pageOps ? ` of ${d.sourcePages} (edited)` : ''}{d.sourceType && !['pdf', 'png', 'jpeg'].includes(d.sourceType) ? ` · converted from ${d.sourceType.toUpperCase()}` : ''}</span>{d.scanStatus === 'Clean' && <span className="muted" title={d.scanDetail}> · scanned</span>}</span>
                <button className="btn sm ghost" disabled={!!busy} onClick={() => setPagesOf(d)}>Pages</button>
                <button className="btn sm ghost" disabled={i === 0 || !!busy} onClick={() => move(i, -1)} aria-label={`Move ${d.fileName} up`}>↑</button>
                <button className="btn sm ghost" disabled={i === docs.length - 1 || !!busy} onClick={() => move(i, 1)} aria-label={`Move ${d.fileName} down`}>↓</button>
                <button className="btn sm ghost" disabled={!!busy} onClick={() => run('remove', async () => { await api.post(`/api/faxes/${id}/documents/${d.id}/delete`); await load(id!); })}>Remove</button></li>
            ))}</ol>
          ) : <Empty>No documents yet.</Empty>}
          <input ref={fileInput} type="file" multiple accept=".pdf,.jpg,.jpeg,.png,.tif,.tiff,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.rtf,.txt" style={{ display: 'none' }} onChange={e => addFiles(e.target.files)} />
          <div className="fax-row" style={{ marginTop: 10 }}><button className="btn" disabled={!!busy} onClick={() => fileInput.current?.click()}>{busy === 'upload' ? 'Adding and converting…' : 'Add files'}</button>
            {id && <button className="btn ghost" disabled={!!busy} onClick={() => run('preview', async () => { const fid = await save(); window.open(`/api/faxes/${fid}/pdf`, '_blank', 'noopener'); })}>Preview the whole fax</button>}</div>
        </section>
      </div>
      {err && <p className="err" role="alert">{err}</p>}
      <div className="form-actions sticky">
        {id && <button className="btn ghost danger" disabled={!!busy} onClick={() => run('delete', async () => { await api.post(`/api/faxes/${id}/delete`, { reason: '' }); toast('Draft deleted.'); go('fax-list/drafts'); })}>Delete draft</button>}
        <button className="btn" disabled={!!busy} onClick={() => run('save', async () => { await save(); toast('Draft saved.'); })}>{busy === 'save' ? 'Saving…' : 'Save draft'}</button>
        <button className="btn primary" disabled={!!busy} onClick={review}>{busy === 'check' ? 'Checking…' : 'Review and send'}</button>
      </div>
      {pagesOf && id && <Suspense fallback={null}><FaxPageEditor faxId={id} doc={pagesOf} onClose={() => setPagesOf(null)} onSaved={() => { load(id); toast('Pages saved.'); }} /></Suspense>}
      {confirm && id && <SendConfirm id={id} rev={rev} check={confirm} org={v.organization} saveContact={saveContact && !v.contactId} onClose={() => setConfirm(null)} />}
    </>
  );
}
function Input({ label, value, set, req, help }: { label: string; value: string; set: (v: string) => void; req?: boolean; help?: string }) {
  const id = `fx-${label.replace(/\W+/g, '-').toLowerCase()}`;
  return <div className="field"><label htmlFor={id}>{label}{req && <span className="req" aria-hidden="true"> *</span>}</label><input id={id} value={value} onChange={e => set(e.target.value)} aria-required={req} />{help && <small>{help}</small>}</div>;
}

function SendConfirm({ id, rev, check, org, saveContact, onClose }: { id: string; rev: number; check: Check; org: string; saveContact: boolean; onClose: () => void }) {
  const toast = useToast();
  const [ok, setOk] = useState(false), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const [later, setLater] = useState(false), [when, setWhen] = useState('');
  const send = async () => {
    if (later && !when) { setErr('Choose when to send it.'); return; }
    setBusy(true); setErr('');
    try {
      await api.post(`/api/faxes/${id}/send`, { rev, confirm: { toNumber: check.toNumber, pages: check.pages, matterId: check.matterId }, saveContact, scheduleAt: later ? when : '' });
      toast(later ? 'Fax scheduled. You can take it back to a draft until it goes out.' : 'Fax sent to the carrier. You’ll be emailed the result.'); go(`fax/${id}`);
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  return (
    <Modal title="Check before sending" onClose={onClose} footer={<>
      <button className="btn ghost" onClick={onClose}>Back to the draft</button>
      <button className="btn primary" disabled={!ok || busy} onClick={send}>{busy ? 'Sending…' : later ? 'Schedule fax' : 'Send fax'}</button></>}>
      <DefList items={[['Send to', <strong>{org} · {check.toDisplay}</strong>], ['Client / matter', check.matter || 'None'], ['Pages', `${check.pages} (including the cover sheet, if any)`], ['Estimated carrier cost', `about US$${check.estUsd.toFixed(3)}`]]} />
      <iframe className="fax-preview" title="Fax preview" src={`/api/faxes/${id}/pdf`} />
      <div className="fax-row" style={{ marginTop: 12 }}>
        <label className="chk"><input type="radio" name="when" checked={!later} onChange={() => setLater(false)} /> Send now</label>
        <label className="chk"><input type="radio" name="when" checked={later} onChange={() => setLater(true)} /> Schedule for</label>
        {later && <input type="datetime-local" aria-label="Send at (Toronto time)" value={when} onChange={e => setWhen(e.target.value)} />}
        {later && <span className="muted">Toronto time, up to 30 days ahead</span>}
      </div>
      <label className="chk" style={{ marginTop: 12 }}><input type="checkbox" checked={ok} onChange={e => setOk(e.target.checked)} /> I’ve checked the destination number, the matter, the page count and the preview.</label>
      {err && <p className="err" role="alert">{err}</p>}
      <p className="note">This exact PDF is kept with the fax record. Fax isn’t encrypted end to end; don’t send what shouldn’t travel by fax.</p>
    </Modal>
  );
}

/* ---------------- Fax detail ---------------- */
export function FaxDetail({ id }: { id: string }) {
  const { members } = useSession();
  const toast = useToast();
  const meta = useMeta();
  const d = useLoad(() => api.get<Detail>(`/api/faxes/${id}`), [id]);
  const matters = useLoad(() => api.get<{ matters: MatterLite[] }>('/api/matters'), []);
  const [dialog, setDialog] = useState<'' | 'assign' | 'retry' | 'resolve' | 'file' | 'details' | 'delete' | 'unknown'>('');
  const act = async (fn: () => Promise<unknown>, msg: string) => { try { await fn(); toast(msg); d.reload(); window.dispatchEvent(new Event('momentum:fax')); } catch (e) { toast((e as Error).message); } };
  useEffect(() => { window.dispatchEvent(new Event('momentum:fax')); }, [id]);
  return (
    <Loaded state={d}>{({ fax: f, documents, attempts, events, assignments, log, can, contact }) => {
      const out = f.direction === 'out';
      const finalDoc = documents.find(x => x.kind === 'final' || x.kind === 'inbound');
      const unresolved = (f.status === 'Failed' || f.status === 'Unknown') && !f.resolvedAt;
      const scheduled = f.status === 'Queued' && !!f.scheduledAt && f.scheduledAt > new Date().toISOString();
      const flagged = finalDoc?.scanStatus === 'Infected';
      return (
        <>
          <PageHead title={`${out ? 'Outgoing' : 'Incoming'} fax ${ref(f.refNo)}`} crumb={<a href={href(out ? (unresolved ? 'fax-list/failed' : 'fax-list/sent') : 'fax-list/inbox')}>← {out ? (unresolved ? 'Failed' : 'Sent') : 'Inbox'}</a>}
            sub={<><FaxStatus f={f} /> {f.urgent ? <Pill cls="bad">Urgent</Pill> : null} {f.legalHold ? <Pill cls="warn">Legal hold</Pill> : null} {f.escalatedAt ? <Pill cls="bad">Escalated</Pill> : null}</>}
            actions={<>
              {finalDoc && !flagged && <a className="btn" href={`/api/faxes/${f.id}/pdf?download=1`}>Download PDF</a>}
              {out && <a className="btn" href={`/api/faxes/${f.id}/confirmation?download=1`}>Confirmation</a>}
              {out && <button className="btn" onClick={() => act(async () => { const r = await api.post<{ id: string }>(`/api/faxes/${f.id}/duplicate`); go(`fax-send/${r.id}`); }, 'Copied to a new draft.')}>Duplicate as draft</button>}
            </>} />

          {unresolved && (
            <section className="card fax-alert bad">
              <h3>{f.status === 'Unknown' ? 'Delivery not confirmed' : `Not delivered: ${f.failureLabel}`}</h3>
              <p style={{ marginTop: 0 }}>{f.failureReason}</p>
              <p className="muted">{f.failureAction}.</p>
              <div className="fax-row">
                {can.retry && f.failureCategory !== 'invalid_number' && <button className="btn primary" onClick={() => setDialog(f.status === 'Unknown' ? 'unknown' : 'retry')}>Resend</button>}
                {can.retry && <button className="btn" onClick={() => setDialog('resolve')}>Mark resolved</button>}
              </div>
            </section>
          )}
          {scheduled && <section className="card fax-alert"><h3>Scheduled</h3><p style={{ margin: 0 }}>Goes out {fmtToronto(f.scheduledAt)} (Toronto time).</p>
            {can.retry && <div className="fax-row" style={{ marginTop: 10 }}><button className="btn" onClick={() => act(async () => { await api.post(`/api/faxes/${f.id}/unschedule`); go(`fax-send/${f.id}`); }, 'Back to draft.')}>Back to draft</button>
              <button className="btn ghost" onClick={() => act(() => api.post(`/api/faxes/${f.id}/cancel`), 'Cancelled.')}>Cancel it</button></div>}</section>}
          {flagged && <section className="card fax-alert bad"><h3>Flagged by the virus scanner</h3><p style={{ margin: 0 }}>{finalDoc?.scanDetail}. The fax is kept for the record but can’t be opened or downloaded in Momentum. Management has been told.</p></section>}
          {f.status === 'Retrying' && <section className="card fax-alert warn"><h3>Retrying automatically</h3><p style={{ margin: 0 }}>{f.failureLabel}: {f.failureReason}. Next attempt {fmtToronto(f.nextRetryAt)}.</p>
            {can.retry && <div className="fax-row" style={{ marginTop: 10 }}><button className="btn" onClick={() => act(() => api.post(`/api/faxes/${f.id}/cancel`), 'Cancelled.')}>Cancel the retry</button></div>}</section>}
          {f.resolvedAt && <p className="note">Resolved {fmtToronto(f.resolvedAt)}: {f.resolvedNote}</p>}

          {!out && (
            <section className="card">
              <h3>Processing</h3>
              <div className="fax-steps">
                <Step done={!!f.readAt} label="Read" when={f.readAt} />
                <Step done={!!f.assignedId} label={f.assignedName ? `Assigned to ${f.assignedName}` : 'Assigned'} when={f.assignedAt} />
                <Step done={f.boxStatus === 'Filed'} label={f.boxStatus === 'Failed' ? 'Box filing failed' : 'Filed in Box'} bad={f.boxStatus === 'Failed'} />
                <Step done={!!f.processedAt} label="Processed" when={f.processedAt} />
              </div>
              <div className="fax-row" style={{ marginTop: 12 }}>
                {can.assign && <button className="btn primary" onClick={() => setDialog('assign')}>{f.assignedId ? 'Reassign' : 'Assign'}</button>}
                {can.file && f.boxStatus !== 'Filed' && <button className="btn" onClick={() => setDialog('file')}>File in Box</button>}
                {can.process && <button className="btn" onClick={() => act(() => api.post(`/api/faxes/${f.id}/processed`, { processed: !f.processedAt }), f.processedAt ? 'Marked not processed.' : 'Marked processed.')}>{f.processedAt ? 'Mark not processed' : 'Mark processed'}</button>}
              </div>
            </section>
          )}

          <div className="fax-detail">
            <section className="card">
              <h3>Details <button className="btn sm" onClick={() => setDialog('details')}>Edit notes{out ? ' and deadline' : ' and sender'}</button></h3>
              <DefList items={[
                [out ? 'To' : 'From', <>{f.organization || <span className="muted">Unknown sender</span>}{f.attention ? ` · Attn: ${f.attention}` : ''}<div>{faxNumber(out ? f.toNumber : f.fromNumber)}</div></>],
                [out ? 'From' : 'To', `${faxNumber(out ? f.fromNumber : f.toNumber)}${out && f.senderName ? ` · sent by ${f.senderName}` : ''}`],
                ['Subject', f.subject], ['Client / matter', matterLabel(f)], ['Pages', out ? `${f.pages}${f.pagesSent !== null ? ` (carrier confirmed ${f.pagesSent})` : ''}` : String(f.pages)],
                ...(out ? [['Submitted', fmtToronto(f.submittedAt)], ['Completed', fmtToronto(f.completedAt)], ['Deadline', f.deadline ? f.deadline.replace('T', ' ') : '']] as [string, string][] : [['Received', fmtToronto(f.receivedAt)]] as [string, string][]),
                ['Saved contact', contact ? `${contact.organization}${contact.contact ? ` · ${contact.contact}` : ''}` : ''],
                ['Box', f.boxStatus === 'Filed' ? <Ext href={f.boxLink}>Filed</Ext> : f.boxStatus === 'Failed' ? <span style={{ color: 'var(--bad)' }}>Failed: {f.boxError}</span> : f.boxStatus || 'Not filed'],
                ['Notes', <span className="pre-wrap">{f.notes}</span>],
                ['Virus scan', finalDoc?.scanStatus ? `${finalDoc.scanStatus}${finalDoc.scanDetail ? ` (${finalDoc.scanDetail})` : ''}` : ''],
                ...(out && f.scheduledAt ? [['Scheduled for', fmtToronto(f.scheduledAt)] as [string, string]] : []),
                ['Document fingerprint', f.finalHash ? <code className="hash" title="SHA-256 of the exact PDF sent or received">{f.finalHash}</code> : ''],
              ]} />
              {out && f.message && <><h4 className="fax-h4">Cover message</h4><p className="pre-wrap" style={{ marginTop: 0 }}>{f.message}</p></>}
            </section>
            <section className="card">
              <h3>Document</h3>
              {flagged ? <Empty>Flagged by the virus scanner: not shown.</Empty> : finalDoc ? <iframe className="fax-preview" title={`Fax ${ref(f.refNo)}`} src={`/api/faxes/${f.id}/pdf`} /> : <Empty>No document stored. See the notes.</Empty>}
            </section>
          </div>

          {out && <section className="card"><h3>Transmission attempts</h3>
            <DataTable rows={attempts} rowKey={a => a.id} empty="Not submitted yet." columns={[
              { label: '#', render: a => a.attempt }, { label: 'Requested by', render: a => a.requestedName ?? <span className="muted">Automatic retry</span> },
              { label: 'Submitted', render: a => fmtToronto(a.submittedAt) }, { label: 'Started', render: a => fmtToronto(a.startedAt) }, { label: 'Ended', render: a => fmtToronto(a.completedAt) },
              { label: 'Pages', num: true, render: a => a.pagesSent ?? '—' }, { label: 'Duration', render: a => (a.durationSecs !== null ? `${a.durationSecs}s` : '—') },
              { label: 'Result', render: a => <><Pill cls={FAX_STATUS[a.status] ?? ''}>{a.status}</Pill>{a.failureReason && <div className="muted">{a.failureReason}</div>}</> },
              { label: 'Carrier ref.', render: a => <code className="hash">{a.providerRef ?? '—'}</code> },
            ]} />
          </section>}

          {!out && assignments.length > 0 && <section className="card"><h3>Assignment history</h3>
            <DataTable rows={assignments} rowKey={a => a.id} empty="" columns={[
              { label: 'When', render: a => fmtToronto(a.createdAt) }, { label: 'Assigned to', render: a => a.assignedName ?? 'Unassigned' }, { label: 'Matter', render: a => a.fileNumber ?? '—' },
              { label: 'By', render: a => a.byName ?? '—' }, { label: 'Note', render: a => a.note || '—' },
            ]} /></section>}

          <section className="card"><h3>History</h3>
            <DataTable rows={log} rowKey={l => String(l.seq)} empty="Nothing yet." columns={[
              { label: 'When (Toronto)', render: l => fmtToronto(l.at) }, { label: 'Who', render: l => l.actorName ?? <span className="muted">Momentum</span> }, { label: 'What', render: l => <strong>{l.action}</strong> }, { label: 'Detail', render: l => <span className="muted">{l.detail}</span> },
            ]} />
            {events.length > 0 && <details className="fax-events"><summary>Carrier events ({events.length}), kept exactly as received</summary>
              <ul>{events.map(e => <li key={e.eventId}><code>{e.eventType}</code> · {fmtToronto(e.occurredAt ?? e.receivedAt)}{e.error && <span className="muted"> · {e.error}</span>}</li>)}</ul></details>}
          </section>

          <div className="fax-row" style={{ marginBottom: 24 }}>
            {can.legalHold && <button className="btn sm" onClick={() => act(() => api.post(`/api/faxes/${f.id}/legal-hold`, { on: !f.legalHold }), f.legalHold ? 'Legal hold removed.' : 'Legal hold on.')}>{f.legalHold ? 'Remove legal hold' : 'Place legal hold'}</button>}
            {can.delete && <button className="btn sm ghost danger" onClick={() => setDialog('delete')}>Delete record</button>}
          </div>

          {dialog === 'assign' && <FormModal title={`Assign fax ${ref(f.refNo)}`} onClose={() => setDialog('')} submitLabel="Assign"
            initial={{ assignedId: f.assignedId ?? '', matterId: f.matterId ?? '', createTask: !f.assignedId }}
            fields={[
              { k: 'assignedId', l: 'Employee', t: 'select', o: members.filter(m => m.active && (m.role === 'Owner' || m.divisions.includes('jdco'))).map(m => [m.id, pickName(m)] as [string, string]) },
              { k: 'matterId', l: 'Client / matter', t: 'select', o: (matters.data?.matters ?? []).map(m => [m.id, `${m.fileNumber} · ${clientName(m)}`] as [string, string]) },
              { k: 'note', l: 'Note for them', t: 'textarea', full: true },
              { k: 'createTask', l: 'Task', t: 'check', cl: 'Add “Review incoming fax” to their task tracker', full: true },
            ]}
            note="They get an email with a sign-in link (never the document) and an alert in their Attention centre."
            onSubmit={async x => { await api.post(`/api/faxes/${f.id}/assign`, { assignedId: x.assignedId || null, matterId: x.matterId || null, note: x.note ?? '', createTask: !!x.createTask, rev: f.rev }); toast('Assigned.'); d.reload(); }} />}
          {dialog === 'file' && <FormModal title="File in Box" onClose={() => setDialog('')} submitLabel={meta.data?.boxConnected ? 'File in Box' : 'Save Box link'}
            intro={meta.data?.boxConnected
              ? <p style={{ marginTop: 0 }}>Momentum uploads <strong>{f.boxNames.doc}</strong>{out ? <> and <strong>{f.boxNames.confirmation}</strong></> : null} to the matter’s correspondence folder. {f.matterId ? '' : 'Choose the matter first.'}</p>
              : <p style={{ marginTop: 0 }}>Box filing isn’t connected yet. Download the PDF{out ? ' and the confirmation' : ''}, save {out ? 'them' : 'it'} in the matter’s correspondence folder as <strong>{f.boxNames.doc}</strong>{out ? <> and <strong>{f.boxNames.confirmation}</strong></> : null}, then paste the Box link here.</p>}
            fields={meta.data?.boxConnected ? [] : [{ k: 'boxLink', l: 'Box link', t: 'url', req: true, full: true }]}
            onSubmit={async x => { await api.post(`/api/faxes/${f.id}/file`, { boxLink: x.boxLink ?? '' }); toast('Filed.'); d.reload(); }} />}
          {dialog === 'details' && <FormModal title="Edit details" onClose={() => setDialog('')} initial={{ notes: f.notes, organization: f.organization, deadline: f.deadline }}
            fields={[...(out ? [{ k: 'deadline', l: 'Delivery deadline (Toronto time)', t: 'datetime' } as Field] : [{ k: 'organization', l: 'Sender organization', help: 'Who the fax is from, for searching and filing.' } as Field]),
              { k: 'notes', l: 'Notes', t: 'textarea', rows: 5, full: true }]}
            onSubmit={async x => { await api.patch(`/api/faxes/${f.id}/details`, { notes: x.notes ?? '', organization: x.organization ?? '', deadline: x.deadline ?? '', rev: f.rev }); toast('Saved.'); d.reload(); }} />}
          {dialog === 'resolve' && <FormModal title="Mark resolved" size="narrow" onClose={() => setDialog('')} submitLabel="Mark resolved" fields={[{ k: 'note', l: 'How was it resolved?', t: 'textarea', req: true, full: true, help: 'For example: sent by courier, or the recipient confirmed they have it.' }]}
            onSubmit={async x => { await api.post(`/api/faxes/${f.id}/resolve`, { note: x.note }); toast('Resolved.'); d.reload(); }} />}
          {dialog === 'retry' && <Confirm title="Resend this fax?" label="Resend" onClose={() => setDialog('')} text={<>The same PDF ({f.pages} pages) goes to {faxNumber(f.toNumber)} again as attempt {f.attempts + 1}.</>}
            onConfirm={() => act(() => api.post(`/api/faxes/${f.id}/retry`, {}), 'Resent.')} />}
          {dialog === 'unknown' && <Confirm title="Resend a fax that may have arrived?" label="It didn’t arrive: resend" onClose={() => setDialog('')}
            text={<>Momentum couldn’t confirm whether this fax was delivered. <strong>Check with the recipient first</strong>, so they don’t get it twice. Resend only if they confirm it didn’t arrive.</>}
            onConfirm={() => act(() => api.post(`/api/faxes/${f.id}/retry`, { confirmUnknown: true }), 'Resent.')} />}
          {dialog === 'delete' && <FormModal title="Delete this fax record?" size="narrow" onClose={() => setDialog('')} submitLabel="Delete permanently"
            intro={<p style={{ marginTop: 0 }}>This permanently deletes the record and its documents. The audit trail keeps a note that it was deleted, by whom and why. It can’t be undone.</p>}
            fields={[{ k: 'reason', l: 'Reason', t: 'textarea', req: true, full: true }]}
            onSubmit={async x => { await api.post(`/api/faxes/${f.id}/delete`, { reason: x.reason }); toast('Deleted.'); go('fax'); }} />}
        </>
      );
    }}</Loaded>
  );
}
const Step = ({ done, label, when, bad }: { done: boolean; label: string; when?: string | null; bad?: boolean }) => (
  <div className={`fax-step${done ? ' done' : ''}${bad ? ' bad' : ''}`}><span className="dot" aria-hidden="true">{done ? '✓' : bad ? '!' : ''}</span><div><strong>{label}</strong>{when && <div className="muted">{fmtToronto(when)}</div>}</div></div>
);

/* ---------------- Contacts ---------------- */
export function FaxContacts() {
  const toast = useToast();
  const { me } = useSession();
  const list = useLoad(() => api.get<{ contacts: Contact[]; categories: string[] }>('/api/fax/contacts'), []);
  const [editing, setEditing] = useState<Contact | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Contact | null>(null);
  const [cat, setCat] = useState('');
  const yearAgo = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
  return (
    <>
      <PageHead title="Fax contacts" sub="Insurers, adjusters, medical providers, counsel, courts and others the firm faxes. Check numbers marked “Check number” before relying on them."
        actions={<button className="btn primary" onClick={() => setEditing('new')}>Add contact</button>} />
      <Loaded state={list}>{d => (
        <>
          <div className="tabs"><button className={!cat ? 'on' : ''} onClick={() => setCat('')}>All</button>{d.categories.map(c => <button key={c} className={cat === c ? 'on' : ''} onClick={() => setCat(c)}>{c}</button>)}</div>
          <DataTable rows={d.contacts.filter(c => !cat || c.category === cat)} rowKey={c => c.id} no={c => c.number} empty="No contacts yet."
            search={{ placeholder: 'Search organization, person, number or notes', text: c => [c.organization, c.contact, c.department, c.fax, faxNumber(c.fax), c.altFax, c.phone, c.email, c.category, c.jurisdiction, c.notes].join(' ') }}
            columns={[
              { label: 'Organization', render: c => <><strong>{c.organization}</strong>{c.department && <div className="muted">{c.department}</div>}</> },
              { label: 'Contact', render: c => <>{c.contact || '—'}{c.email && <div className="muted">{c.email}</div>}</> },
              { label: 'Fax', render: c => <>{faxNumber(c.fax)}{c.altFax && <div className="muted">Alt. {faxNumber(c.altFax)}</div>}</> },
              { label: 'Phone', render: c => c.phone || '—' },
              { label: 'Category', render: c => c.category || '—' }, { label: 'Jurisdiction', render: c => c.jurisdiction || '—' },
              { label: 'Verified', render: c => !c.lastVerified ? <Pill cls="warn">Check number</Pill> : c.lastVerified < yearAgo ? <><Pill cls="warn">Check number</Pill><div className="muted">{fmtDate(c.lastVerified)}</div></> : fmtDate(c.lastVerified) },
              { label: 'Faxes', num: true, render: c => c.faxCount },
              { label: '', render: c => <div className="acts-cell"><button className="btn sm" onClick={() => setEditing(c)}>Edit</button>{isOwner(me) && <button className="btn sm danger-ghost" onClick={() => setDeleting(c)}>Delete permanently</button>}</div> },
            ]} />
          {editing && <FormModal title={editing === 'new' ? 'Add fax contact' : 'Edit fax contact'} onClose={() => setEditing(null)}
            initial={editing === 'new' ? {} : { ...editing, fax: faxNumber(editing.fax), altFax: editing.altFax ? faxNumber(editing.altFax) : '' }}
            fields={[
              { k: 'organization', l: 'Organization', req: true }, { k: 'contact', l: 'Contact person' }, { k: 'department', l: 'Department' },
              { k: 'category', l: 'Category', t: 'select', o: d.categories }, { k: 'fax', l: 'Fax', req: true, help: '416-555-0101, or + and the country code' }, { k: 'altFax', l: 'Alternate fax' },
              { k: 'phone', l: 'Telephone', t: 'tel' }, { k: 'email', l: 'Email', t: 'email' }, { k: 'jurisdiction', l: 'Jurisdiction' },
              { k: 'lastVerified', l: 'Number last verified', t: 'date', help: 'When someone confirmed this number is current.' }, { k: 'notes', l: 'Notes', t: 'textarea', full: true },
            ]}
            onSubmit={async v => {
              const p = { organization: v.organization, contact: v.contact ?? '', department: v.department ?? '', fax: v.fax, altFax: v.altFax ?? '', phone: v.phone ?? '', email: v.email ?? '', category: v.category ?? '', jurisdiction: v.jurisdiction ?? '', lastVerified: v.lastVerified ?? '', notes: v.notes ?? '' };
              if (editing === 'new') await api.post('/api/fax/contacts', p); else await api.patch(`/api/fax/contacts/${editing.id}`, { ...p, rev: editing.rev });
              toast('Contact saved.'); list.reload();
            }} />}
          {deleting && <Confirm title="Delete this contact?" label="Delete" onClose={() => setDeleting(null)} text={<>This removes <strong>{deleting.organization}</strong> from the directory. Faxes already sent keep their details.</>}
            onConfirm={async () => { await api.post(`/api/fax/contacts/${deleting.id}/delete`); toast('Contact deleted.'); list.reload(); }} />}
        </>
      )}</Loaded>
    </>
  );
}

/* ---------------- Reports ---------------- */
type Report = { from: string; to: string; totals: Record<string, number | null>; people: { id: string; name: string; sent: number; delivered: number; failed: number; pages: number; assigned: number; processed: number }[];
  log: { id: string; refNo: number; direction: 'in' | 'out'; status: string; fromNumber: string; toNumber: string; organization: string; subject: string; pages: number; attempts: number; submittedAt: string | null; completedAt: string | null; receivedAt: string | null; senderName: string | null; assignedName: string | null; fileNumber: string | null; outstanding: string }[] };
export function FaxReports({ from: f0, to: t0 }: { from?: string; to?: string }) {
  const today = businessToday();
  const [from, setFrom] = useState(f0 || today.slice(0, 8) + '01'), [to, setTo] = useState(t0 || today);
  const r = useLoad(() => api.get<Report>(`/api/fax/reports${qs({ from, to })}`), [from, to]);
  const toast = useToast();
  return (
    <>
      <PageHead title="Fax reports" sub="Volumes, usage by employee, success and failure, retries, processing time and estimated cost. Management only. Costs are estimates from the rates in Settings; check the carrier’s invoice."
        actions={<><button className="btn" onClick={() => api.download(`/api/fax/reports.csv${qs({ from, to })}`, `fax-report-${from}-to-${to}.csv`).catch(e => toast((e as Error).message))}>Export CSV (opens in Excel)</button><button className="btn" onClick={() => window.print()}>Print or save as PDF</button></>} />
      <div className="toolbar">
        <label>From <input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label>To <input type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
        <button className="btn sm" onClick={() => { setFrom(today.slice(0, 8) + '01'); setTo(today); }}>This month</button>
        <button className="btn sm" onClick={() => { const d = new Date(Date.parse(today.slice(0, 8) + '01T12:00:00Z') - 86400000).toISOString().slice(0, 10); setFrom(d.slice(0, 8) + '01'); setTo(d); }}>Last month</button>
      </div>
      <Loaded state={r}>{d => (
        <>
          <div className="tiles">
            {([['Received', `${d.totals.received} (${d.totals.pagesIn} pages)`], ['Delivered', d.totals.delivered], ['Failed or unconfirmed', d.totals.failed], ['Pages sent', d.totals.pagesOut], ['Attempts / retries', `${d.totals.attempts} / ${d.totals.retries}`],
              ['Unassigned now', d.totals.unassigned], ['Unresolved failures now', d.totals.unresolvedFailures], ['Avg. time to process', d.totals.avgProcessingHours === null ? '—' : `${d.totals.avgProcessingHours} h`], ['Estimated cost', `US$${Number(d.totals.estCostUsd).toFixed(2)}`]] as [string, ReactNode][])
              .map(([k, v]) => <div key={k} className="tile"><div className="k">{k}</div><div className="v small">{v}</div></div>)}
          </div>
          <section className="card"><h3>By employee</h3>
            <DataTable rows={d.people} rowKey={p => p.id} empty="No activity in this period." columns={[
              { label: 'Employee', render: p => p.name }, { label: 'Sent', num: true, render: p => p.sent }, { label: 'Delivered', num: true, render: p => p.delivered }, { label: 'Failed', num: true, render: p => p.failed },
              { label: 'Pages sent', num: true, render: p => p.pages }, { label: 'Assigned (incoming)', num: true, render: p => p.assigned }, { label: 'Processed', num: true, render: p => p.processed },
            ]} /></section>
          <section className="card"><h3>Detailed log</h3>
            <DataTable rows={d.log} rowKey={x => x.id} empty="No faxes in this period." search={{ placeholder: 'Search the log', text: x => [ref(x.refNo), x.organization, x.subject, x.fromNumber, x.toNumber, x.senderName ?? '', x.assignedName ?? '', x.fileNumber ?? '', x.status, x.outstanding].join(' ') }}
              columns={[
                { label: 'Ref.', render: x => <a href={href(`fax/${x.id}`)}>{ref(x.refNo)}</a> }, { label: 'When (Toronto)', render: x => fmtToronto(x.receivedAt ?? x.submittedAt) },
                { label: 'In/out', render: x => <span className={`fax-dir ${x.direction}`}>{x.direction === 'in' ? 'In' : 'Out'}</span> }, { label: 'Number', render: x => faxNumber(x.direction === 'in' ? x.fromNumber : x.toNumber) },
                { label: 'Organization', render: x => x.organization || '—' }, { label: 'Subject', render: x => x.subject || '—' }, { label: 'File', render: x => x.fileNumber ?? '—' },
                { label: 'Employee', render: x => (x.direction === 'in' ? x.assignedName : x.senderName) ?? '—' }, { label: 'Pages', num: true, render: x => x.pages },
                { label: 'Status', render: x => <Pill cls={FAX_STATUS[x.status] ?? ''}>{x.status}</Pill> }, { label: 'Outstanding', render: x => (x.outstanding ? <Pill cls="warn">{x.outstanding}</Pill> : '—') },
              ]} /></section>
        </>
      )}</Loaded>
    </>
  );
}

/* ---------------- Settings ---------------- */
type SettingsData = { settings: Record<string, any>; logo: { id: string; fileName: string } | null;
  health: { provider: string | null; missing: string[]; webhookUrl: string; pendingEvents: number; lastEventAt: string | null; box: boolean; scanner: boolean; emailIssuesThisWeek: number } };
type Audit = { log: { seq: number; at: string; action: string; detail: string; faxId: string | null; refNo: number | null; actorName: string | null }[]; chain: { ok: boolean; entries: number; brokenAt: number | null };
  notices: { kind: string; subject: string; status: string; error: string; recipients: string; createdAt: string }[] };
const list = (v: unknown) => String(v ?? '').split(/[,\n;]+/).map(s => s.trim()).filter(Boolean);

export function FaxSettings() {
  const { members } = useSession();
  const toast = useToast();
  const s = useLoad(() => api.get<SettingsData>('/api/fax/settings'), []);
  const audit = useLoad(() => api.get<Audit>('/api/fax/audit'), []);
  const meta = useMeta();
  const [editing, setEditing] = useState(false);
  const logo = useRef<HTMLInputElement>(null), sim = useRef<HTMLInputElement>(null);
  const upload = async (path: string, file?: File | null, msg = 'Uploaded.') => {
    if (!file) return;
    try { await api.upload(path, file); toast(msg); s.reload(); audit.reload(); } catch (e) { toast((e as Error).message); }
  };
  return (
    <>
      <PageHead title="Fax settings" sub="Fax number, cover sheet, notifications, retries, Box folders and costs. Carrier keys are server secrets and are never shown or edited here."
        actions={<button className="btn primary" onClick={() => setEditing(true)} disabled={!s.data}>Edit settings</button>} />
      <Loaded state={s}>{({ settings: x, health: h, logo: lg }) => (
        <>
          <section className={`card${h.missing.length ? ' fax-alert warn' : ''}`}>
            <h3>Carrier connection</h3>
            <DefList items={[
              ['Carrier', h.provider ? (h.provider === 'telnyx' ? 'Telnyx Programmable Fax' : 'Simulated (development only)') : 'Not set'],
              ['Status', h.missing.length ? <span style={{ color: 'var(--bad)' }}>Not ready. Missing on the server: {h.missing.join(', ')}</span> : x.faxNumber ? <span style={{ color: 'var(--ok)' }}>Ready</span> : 'Connected; set the fax number below'],
              ['Webhook address for the carrier', <code className="hash">{h.webhookUrl}</code>],
              ['Last carrier event', fmtToronto(h.lastEventAt)], ['Events waiting to be processed', String(h.pendingEvents)],
              ['Box filing', h.box ? 'Connected' : 'Not connected (staff paste Box links by hand)'],
              ['Virus scanning', h.scanner ? 'On (ClamAV): uploads and received faxes are scanned' : 'Off. Turning it on needs a server with 4 GB of memory (GO-LIVE.md, section 14.6)'], ['Email problems this week', h.emailIssuesThisWeek ? <span style={{ color: 'var(--bad)' }}>{h.emailIssuesThisWeek} (see Notifications below)</span> : 'None'],
            ]} />
          </section>
          <section className="card"><h3>Number and cover sheet <span><a className="btn sm" href="/api/fax/settings/sample-cover" target="_blank" rel="noopener">Preview cover sheet</a></span></h3>
            <DefList items={[['Firm fax number', x.faxNumber ? faxNumber(x.faxNumber) : <span style={{ color: 'var(--bad)' }}>Not set</span>], ['Caller ID name', x.senderName], ['Firm name', x.firmName], ['Address', x.address], ['Telephone', x.phone], ['Website', x.website],
              ['Confidentiality notice', <span className="pre-wrap">{x.confidentiality}</span>],
              ['Logo', <>{lg ? <img src="/api/fax/settings/logo" alt="Cover sheet logo" style={{ maxHeight: 48, display: 'block', marginBottom: 6 }} /> : 'None: the firm name is printed instead. '}
                <button className="btn sm" onClick={() => logo.current?.click()}>{lg ? 'Replace logo' : 'Upload logo'}</button>
                <input ref={logo} type="file" accept="image/png,image/jpeg" style={{ display: 'none' }} onChange={e => upload('/api/fax/settings/logo', e.target.files?.[0], 'Logo saved.')} /> <span className="muted">Use the approved JD&Co logo (PNG or JPG) from Letterhead & logos.</span></>]]} />
          </section>
          <section className="card"><h3>People and notifications</h3>
            <DefList items={[['Management emails', x.managementEmails.join(', ')], ['Intake staff', x.intakeMemberIds.map((id: string) => members.find(m => m.id === id)?.name ?? 'Removed person').join(', ') || 'None'],
              ['Other intake emails', x.intakeEmails.join(', ')], ['Send notices from', x.notifyFromEmail ? `${x.notifyFromName} <${x.notifyFromEmail}>` : <span style={{ color: 'var(--bad)' }}>Not set: emails can’t be sent</span>],
              ['Unassigned reminders', x.unassignedReminderHours ? `Every ${x.unassignedReminderHours} hours` : 'Off'], ['Daily report', x.dailyReport ? `${x.dailyReportHour}:00 Toronto time, for the previous day` : 'Off'], ['Monthly report', x.monthlyReport ? 'On the 1st, for the previous month' : 'Off']]} />
          </section>
          <section className="card"><h3>Retries, Box, retention and costs</h3>
            <DefList items={[['Automatic retries', `Up to ${x.maxAutoRetries} more attempts: busy after ${x.retryBusyMinutes} min, no answer after ${x.retryNoAnswerMinutes} min, network error after ${x.retryNetworkMinutes} min`],
              ['Status check', `Ask the carrier after ${x.statusCheckMinutes} minutes without a result; mark Unknown after ${x.statusCheckMinutes * 2}`],
              ['Box correspondence folder', `“${x.boxFolderName}” inside each matter’s Box folder`], ['Retention', `${x.retentionYears} years (records are never deleted automatically; legal holds block deletion)`],
              ['Rates', `US$${x.costPerPageUsd} per page, US$${x.numberMonthlyUsd} a month for the number`], ['Spending alerts', x.spendAlertsUsd.map((n: number) => `US$${n}`).join(', ') + ' (alerts only; faxing is never switched off)']]} />
          </section>
          {meta.data?.simulated && <section className="card"><h3>Development: simulate an incoming fax</h3><p className="muted" style={{ marginTop: 0 }}>Choose a PDF to arrive as if faxed from 416-555-0199.</p>
            <button className="btn" onClick={() => sim.current?.click()}>Choose PDF</button><input ref={sim} type="file" accept="application/pdf" style={{ display: 'none' }} onChange={e => upload('/api/fax/simulate/incoming', e.target.files?.[0], 'Incoming fax simulated. See the Inbox.')} /></section>}
          {editing && <FormModal title="Fax settings" onClose={() => setEditing(false)}
            initial={{ ...x, managementEmails: x.managementEmails.join(', '), intakeEmails: x.intakeEmails.join(', '), spendAlertsUsd: x.spendAlertsUsd.join(', '), faxNumber: x.faxNumber ? faxNumber(x.faxNumber) : '' }}
            fields={[
              { k: 'h1', l: 'Number and cover sheet', t: 'h' },
              { k: 'faxNumber', l: 'Firm fax number', help: 'The dedicated number bought from the carrier. Don’t publish it until testing has passed.' }, { k: 'senderName', l: 'Caller ID name' },
              { k: 'firmName', l: 'Firm name', req: true }, { k: 'phone', l: 'Telephone' }, { k: 'address', l: 'Address', full: true }, { k: 'website', l: 'Website' },
              { k: 'confidentiality', l: 'Confidentiality notice', t: 'textarea', rows: 4, req: true, full: true },
              { k: 'h2', l: 'People and notifications', t: 'h' },
              { k: 'managementEmails', l: 'Management emails', full: true, help: 'Separate with commas. Get incoming, delivered, failed, escalation, daily and monthly emails.' },
              { k: 'intakeMemberIds', l: 'Intake staff (see every fax, assign and file)', t: 'multi', o: memberOptions(members, 'jdco') },
              { k: 'intakeEmails', l: 'Other intake emails', full: true, help: 'For example a shared intake mailbox. Separate with commas.' },
              { k: 'notifyFromEmail', l: 'Send notices from (email)', t: 'email', help: 'An address on a domain verified in Amazon SES.' }, { k: 'notifyFromName', l: 'Send notices from (name)' },
              { k: 'unassignedReminderHours', l: 'Remind about unassigned faxes every (hours, 0 = off)', t: 'number' },
              { k: 'dailyReport', l: 'Daily report', t: 'check', cl: 'Email management every morning' }, { k: 'dailyReportHour', l: 'Daily report hour (0–23, Toronto)', t: 'number' },
              { k: 'monthlyReport', l: 'Monthly report', t: 'check', cl: 'Email management on the 1st' },
              { k: 'h3', l: 'Retries and status checks', t: 'h' },
              { k: 'maxAutoRetries', l: 'Automatic retries (additional attempts)', t: 'number' }, { k: 'retryBusyMinutes', l: 'Busy: retry after (minutes)', t: 'number' },
              { k: 'retryNoAnswerMinutes', l: 'No answer: retry after (minutes)', t: 'number' }, { k: 'retryNetworkMinutes', l: 'Network error: retry after (minutes)', t: 'number' },
              { k: 'statusCheckMinutes', l: 'Check with the carrier after (minutes)', t: 'number' },
              { k: 'h4', l: 'Box, retention and costs', t: 'h' },
              { k: 'boxFolderName', l: 'Correspondence folder name', req: true }, { k: 'retentionYears', l: 'Retention (years)', t: 'number' },
              { k: 'costPerPageUsd', l: 'Cost per page (US$)', t: 'number' }, { k: 'numberMonthlyUsd', l: 'Number rental per month (US$)', t: 'number' },
              { k: 'spendAlertsUsd', l: 'Spending alerts (US$, separate with commas)' },
            ]}
            onSubmit={async v => {
              const n = (k: string) => Number(v[k]);
              await api.put('/api/fax/settings', {
                faxNumber: v.faxNumber ?? '', senderName: v.senderName ?? '', firmName: v.firmName, address: v.address ?? '', phone: v.phone ?? '', website: v.website ?? '', confidentiality: v.confidentiality,
                managementEmails: list(v.managementEmails), intakeEmails: list(v.intakeEmails), intakeMemberIds: v.intakeMemberIds ?? [], notifyFromEmail: v.notifyFromEmail ?? '', notifyFromName: v.notifyFromName ?? '',
                unassignedReminderHours: n('unassignedReminderHours'), dailyReport: !!v.dailyReport, dailyReportHour: n('dailyReportHour'), monthlyReport: !!v.monthlyReport,
                maxAutoRetries: n('maxAutoRetries'), retryBusyMinutes: n('retryBusyMinutes'), retryNoAnswerMinutes: n('retryNoAnswerMinutes'), retryNetworkMinutes: n('retryNetworkMinutes'), statusCheckMinutes: n('statusCheckMinutes'),
                boxFolderName: v.boxFolderName, retentionYears: n('retentionYears'), costPerPageUsd: n('costPerPageUsd'), numberMonthlyUsd: n('numberMonthlyUsd'), spendAlertsUsd: list(v.spendAlertsUsd).map(Number),
                rev: x.rev,
              });
              toast('Settings saved.'); s.reload(); audit.reload();
            }} />}
        </>
      )}</Loaded>
      <Loaded state={audit}>{a => (
        <>
          <section className="card"><h3>Audit trail <span className={`pill ${a.chain.ok ? 'ok' : 'bad'}`}>{a.chain.ok ? `Intact · ${a.chain.entries} entries checked` : `Broken at entry ${a.chain.brokenAt}`}</span></h3>
            <p className="muted" style={{ marginTop: 0 }}>Every fax action is recorded here and can’t be edited or deleted. Each entry is sealed to the one before it, so any tampering shows as “Broken”.</p>
            <DataTable rows={a.log} rowKey={l => String(l.seq)} empty="Nothing yet." search={{ placeholder: 'Search the audit trail', text: l => [l.action, l.detail, l.actorName ?? '', l.refNo ? ref(l.refNo) : ''].join(' ') }} columns={[
              { label: '#', num: true, render: l => l.seq }, { label: 'When (Toronto)', render: l => fmtToronto(l.at) }, { label: 'Who', render: l => l.actorName ?? <span className="muted">Momentum</span> },
              { label: 'Fax', render: l => (l.faxId && l.refNo ? <a href={href(`fax/${l.faxId}`)}>{ref(l.refNo)}</a> : '—') }, { label: 'Action', render: l => <strong>{l.action}</strong> }, { label: 'Detail', render: l => <span className="muted">{l.detail}</span> },
            ]} /></section>
          <section className="card"><h3>Notifications</h3>
            <DataTable rows={a.notices} rowKey={n => n.createdAt + n.subject} empty="No emails yet." columns={[
              { label: 'When', render: n => fmtToronto(n.createdAt) }, { label: 'Kind', render: n => n.kind }, { label: 'Subject', render: n => n.subject },
              { label: 'To', render: n => (JSON.parse(n.recipients) as string[]).join(', ') || '—' }, { label: 'Result', render: n => <><Pill cls={n.status === 'Sent' ? 'ok' : n.status === 'Failed' ? 'bad' : 'warn'}>{n.status}</Pill>{n.error && <div className="muted">{n.error}</div>}</> },
            ]} /></section>
        </>
      )}</Loaded>
    </>
  );
}

/* ---------------- Client file: fax history ---------------- */
export function ClientFaxHistory({ clientId, matters }: { clientId: string; matters: { id: string; fileNumber: string }[] }) {
  const list = useLoad(() => api.get<{ faxes: FaxRow[] }>(`/api/faxes${qs({ box: 'all', clientId })}`).catch(e => { if (e instanceof ApiError && e.status === 403) return { faxes: [] as FaxRow[] }; throw e; }), [clientId]);
  const rows = list.data?.faxes ?? [];
  const counts = { in: rows.filter(f => f.direction === 'in').length, sent: rows.filter(f => f.direction === 'out' && f.status === 'Delivered').length, failed: rows.filter(f => f.direction === 'out' && (f.status === 'Failed' || f.status === 'Unknown')).length };
  return (
    <section className="card"><h3>Fax history <span className="fax-row">{matters.map(m => <a key={m.id} className="btn sm" href={href(`fax-send-matter/${m.id}`)}>Send fax{matters.length > 1 ? ` for ${m.fileNumber}` : ' for this client'}</a>)}</span></h3>
      <p className="muted" style={{ marginTop: 0 }}>{counts.in} incoming · {counts.sent} sent · {counts.failed} failed. Shows the faxes you can see.</p>
      <Loaded state={list}>{() => <FaxTable rows={rows} empty="No faxes for this client yet." search={false} />}</Loaded>
    </section>
  );
}

/** Unread incoming faxes for the menu count (checked every minute and when a fax is opened). */
export function useFaxUnread(enabled: boolean, page: string) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const check = () => api.get<Meta>('/api/fax/meta').then(d => live && setN(d.unread), () => undefined);
    check();
    const t = setInterval(check, 60_000);
    window.addEventListener('momentum:fax', check);
    return () => { live = false; clearInterval(t); window.removeEventListener('momentum:fax', check); };
  }, [enabled, page]);
  return n;
}
