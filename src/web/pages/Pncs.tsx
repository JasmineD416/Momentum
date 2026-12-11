import { useState } from 'react';
import { ATTEMPT_METHODS, ATTEMPT_OUTCOMES, CASE_TYPES, PNC_CONTACT_METHODS, PNC_EDITABLE_STATUSES, PNC_STATUSES, URGENCIES } from '../../shared/constants';
import { api, ApiError } from '../api';
import { businessToday, fmtDate, fmtDateTime, money } from '../format';
import { go, href } from '../router';
import { isAdmin, memberOptions, useSession, isOwner } from '../session';
import { CallList, UnmatchedCalls } from './Phone';
import { Confirm, copyText, DataTable, DefList, FormModal, Loaded, Modal, PageHead, Pill, Status, useLoad, useToast, type Field, type Values } from '../ui';
import { DeleteRecord } from '../DeleteRecord';
import { CallButton } from '../CallButton';

type Pnc = { id: string; name: string; email: string; phone: string; status: string; urgency: string; caseType: string; assignedStaffId: string | null; assignedName?: string; intakeName?: string | null; webLinkId?: string | null; webLinkName?: string | null; createdBy?: string | null; nextAction: string; followUp: string; data: Record<string, any>; convertedClientId: string | null; convertedMatterId: string | null; rev: number; attemptCount?: number };
type Attempt = { id: string; at: string; method: string; outcome: string; notes: string; actorName: string | null; historicalStaff: string; direction: 'in' | 'out'; callId: string | null };

/** "Phone", or for Other the description given, e.g. "Other (walk-in)". */
const methodText = (d: Record<string, any>) => (d.contactMethod === 'Other' && d.contactMethodOther ? `Other (${d.contactMethodOther})` : d.contactMethod || '');

const DATA_KEYS = ['dob', 'address', 'preferredContact', 'source', 'referrer', 'lossDate', 'firstContact', 'contactMethod', 'contactMethodOther', 'intakeStaffId', 'summary', 'opposingParty', 'jurisdiction', 'propertyAddress', 'lendingCompany', 'loanAmountCents', 'lenderOrBorrower', 'closingDate', 'licenceType', 'limitationDate', 'noticeDate', 'meetingDate', 'meetingTime', 'verifiedBy', 'verifiedBasis', 'nonRetainerSent', 'letterLink', 'closingReason', 'createdFrom'];

const LENDING_KEYS = ['propertyAddress', 'lendingCompany', 'loanAmountCents', 'lenderOrBorrower', 'closingDate', 'licenceType'];
/** Whether a PNC already has any lending or property details. */
const hasLending = (p?: Pnc) => !!p && LENDING_KEYS.some(k => p.data[k]);

/** Created by Momentum itself (website form, phone call): the intake person can be chosen once someone has spoken with them. */
const systemMade = (p?: Pnc) => !!p && (!!p.webLinkId || !p.createdBy);

export function PncForm({ pnc, prefill, onClose, onSaved }: { pnc?: Pnc; prefill?: Values; onClose: () => void; onSaved: (id: string) => void }) {
  const { members, me } = useSession();
  const toast = useToast();
  const staff = memberOptions(members, 'jdco');
  // Whoever took the call stays selectable on this PNC even if their access has since been switched off.
  const intakeOpts = [...staff];
  if (pnc?.data.intakeStaffId && !staff.some(([sid]) => sid === pnc.data.intakeStaffId)) intakeOpts.push([pnc.data.intakeStaffId, `${pnc.intakeName ?? 'Former staff'} (access off)`]);
  const fields: Field[] = [
    { k: 'h1', l: 'Contact and source', t: 'h' },
    { k: 'name', l: 'Name', req: true }, { k: 'dob', l: 'Date of birth', t: 'date' }, { k: 'phone', l: 'Phone', t: 'tel' }, { k: 'email', l: 'Email', t: 'email' },
    { k: 'address', l: 'Address', full: true }, { k: 'preferredContact', l: 'Preferred contact', t: 'select', o: ['Phone', 'Email', 'Text'] },
    { k: 'source', l: 'Source', t: 'select', o: ['Website', 'Referral', 'Google', 'Social', 'Event', 'Podcast', 'Other'] }, { k: 'referrer', l: 'Referring person or campaign', full: true },
    { k: 'h2', l: 'Intake and responsibility', t: 'h' },
    { k: 'caseType', l: 'Case type', t: 'select', o: CASE_TYPES }, { k: 'lossDate', l: 'Date of loss', t: 'date' },
    { k: 'firstContact', l: 'Date they contacted us', t: 'date' }, { k: 'contactMethod', l: 'How they contacted us', t: 'select', o: PNC_CONTACT_METHODS },
    { k: 'contactMethodOther', l: 'Other: how did they contact us?', when: v => v.contactMethod === 'Other' }, { k: 'urgency', l: 'Urgency', t: 'select', blank: false, o: URGENCIES },
    { k: 'intakeStaffId', l: 'Intake call taken by', t: 'select', o: intakeOpts, req: !systemMade(pnc), help: systemMade(pnc) ? `Came in through ${pnc?.webLinkId ? 'the website form' : 'the phone system'}. Choose who handled the intake call once someone has spoken with them.` : 'The person at the firm who handled the intake call.' }, { k: 'assignedStaffId', l: 'Assigned staff', t: 'select', o: staff },
    { k: 'summary', l: 'Summary', t: 'textarea' }, { k: 'opposingParty', l: 'Opposing party' }, { k: 'jurisdiction', l: 'Jurisdiction (Province/State)' },
    // Lending and property: rarely used, so only shown when editing a PNC that already has some of it.
    ...(hasLending(pnc) ? [
      { k: 'h3', l: 'Lending and property', t: 'h' },
      { k: 'propertyAddress', l: 'Property address', full: true }, { k: 'lendingCompany', l: 'Company' }, { k: 'loanAmountCents', l: 'Loan amount', t: 'money' },
      { k: 'lenderOrBorrower', l: 'Lender or borrower', t: 'select', o: ['Lender', 'Borrower'] }, { k: 'closingDate', l: 'Closing date', t: 'date' }, { k: 'licenceType', l: 'Licence type' },
    ] as Field[] : []),
    { k: 'h4', l: 'Follow-ups and dates', t: 'h' },
    { k: 'nextAction', l: 'Next action' }, { k: 'followUp', l: 'Follow-up date', t: 'date' },
    { k: 'meetingDate', l: 'Meeting date', t: 'date', help: 'Shows on the team calendar for JD&Co staff.' }, { k: 'meetingTime', l: 'Meeting time', help: 'New York time, like 14:00. Optional.' },
    { k: 'limitationDate', l: 'Limitation date (manually verified)', t: 'date' }, { k: 'noticeDate', l: 'Notice date (manually verified)', t: 'date' },
    { k: 'verifiedBy', l: 'Verified by' }, { k: 'verifiedBasis', l: 'Verification basis' },
    { k: 'h5', l: 'Status', t: 'h' },
    { k: 'status', l: 'Status', t: 'select', blank: false, o: PNC_EDITABLE_STATUSES, help: 'Retained and Referred are set through their own workflows.' },
    { k: 'nonRetainerSent', l: 'Non-retainer letter sent', t: 'date' }, { k: 'letterLink', l: 'Letter link', t: 'url' }, { k: 'closingReason', l: 'Closing reason' },
  ];
  const initial: Values = pnc ? { ...pnc.data, ...pnc, loanAmountCents: pnc.data.loanAmountCents ?? '' } : { status: 'New', urgency: 'Normal', intakeStaffId: me.id, firstContact: businessToday(), ...prefill };
  return (
    <FormModal title={pnc ? 'Edit PNC' : 'Add PNC'} fields={fields} initial={initial} onClose={onClose}
      note="Momentum doesn’t calculate limitation or notice periods. Enter only dates a lawyer has verified."
      onSubmit={async v => {
        const data: Record<string, unknown> = {};
        for (const k of DATA_KEYS) data[k] = k === 'loanAmountCents' ? (v[k] || null) : (v[k] ?? '');
        if (data.intakeStaffId === '') data.intakeStaffId = null;
        if (data.contactMethod !== 'Other') data.contactMethodOther = '';
        const status = pnc && ['Retained', 'Referred'].includes(pnc.status) ? 'Consult booked' : v.status;
        const payload = { name: v.name, email: v.email ?? '', phone: v.phone ?? '', status, urgency: v.urgency, caseType: v.caseType ?? '', assignedStaffId: v.assignedStaffId || null, nextAction: v.nextAction ?? '', followUp: v.followUp ?? '', data };
        if (pnc) { await api.patch(`/api/pncs/${pnc.id}`, { ...payload, rev: pnc.rev }); onSaved(pnc.id); }
        else { const r = await api.post<{ id: string }>('/api/pncs', payload); onSaved(r.id); }
        toast('PNC saved.');
      }} />
  );
}

const FILTERS = ['Active', ...PNC_STATUSES, 'All'];
export function Pncs() {
  const [filter, setFilter] = useState('Active');
  const list = useLoad(() => api.get<{ pncs: Pnc[] }>(`/api/pncs?status=${encodeURIComponent(filter)}`), [filter]);
  const [adding, setAdding] = useState(false), [links, setLinks] = useState(false);
  const { me } = useSession();
  const today = businessToday();
  return (
    <>
      <PageHead title="PNC tracker" sub="Potential new clients, from first contact to retainer, referral or non-retainer." actions={<>{isAdmin(me) && <button className="btn" onClick={() => setLinks(true)}>Website form</button>}<button className="btn primary" onClick={() => setAdding(true)}>Add PNC</button></>} />
      <div className="tabs">{FILTERS.map(s => <button key={s} type="button" className={s === filter ? 'on' : ''} aria-pressed={s === filter} onClick={() => setFilter(s)}>{s}</button>)}</div>
      <UnmatchedCalls onCreated={() => list.reload()} />
      <Loaded state={list}>{d => (
        <DataTable rows={d.pncs} rowKey={p => p.id} empty="No PNCs match." search={{ placeholder: 'Search PNCs', text: p => [p.name, p.email, p.phone, p.caseType, p.nextAction, methodText(p.data)].join(' ') }}
          rowClass={p => (p.followUp && p.followUp < today && !['Retained', 'Referred', 'Not retained', 'Closed'].includes(p.status) ? 'overdue' : '')}
          columns={[
            { label: 'No.', num: true, render: (_p, i) => i + 1 },
            { label: 'Contacted us', render: p => p.data.firstContact || p.data.contactMethod ? <>{fmtDate(p.data.firstContact)}<div className="muted">{methodText(p.data) || '—'}</div></> : '—' },
            { label: 'Name', render: p => <><a className="name" href={href(`pnc/${p.id}`)}>{p.name}</a><div className="muted">{p.phone || p.email}</div></> },
            { label: 'Case type', render: p => p.caseType || '—' }, { label: 'Date of loss', render: p => fmtDate(p.data.lossDate) }, { label: 'Urgency', render: p => <Status s={p.urgency} /> },
            { label: 'Intake call by', render: p => p.intakeName ?? (p.webLinkId ? <Pill>Website</Pill> : !p.createdBy ? <Pill>Phone</Pill> : '—') }, { label: 'Assigned', render: p => p.assignedName ?? '—' }, { label: 'Status', render: p => <Status s={p.status} /> },
            { label: 'Next action', render: p => p.nextAction ? <>{p.nextAction}<div className="muted">{fmtDate(p.followUp)}</div></> : '—' },
            { label: 'Attempts', num: true, render: p => p.attemptCount ?? 0 },
          ]} />
      )}</Loaded>
      {adding && <PncForm onClose={() => setAdding(false)} onSaved={id => go(`pnc/${id}`)} />}
      {links && <WebsiteLinks onClose={() => { setLinks(false); list.reload?.(); }} />}
    </>
  );
}

type WebLink = { id: string; name: string; active: boolean; emailBrand: string; emailMode: 'off' | 'checkbox' | 'inquiry'; emailWording: string; uses: number; lastUsedAt: string | null; createdAt: string; createdByName: string | null; revokedAt: string | null; revokedByName: string | null };

/** Administrators: the secret links the firm website's contact form posts to. Each submission becomes a New PNC. */
function WebsiteLinks({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const d = useLoad(() => api.get<{ links: WebLink[]; emailBrands: { id: string; name: string }[] }>('/api/web-intake/links'), []);
  const [emailing, setEmailing] = useState<WebLink | null>(null);
  const [creating, setCreating] = useState(false), [made, setMade] = useState<{ name: string; url: string } | null>(null), [off, setOff] = useState<WebLink | null>(null);
  const reload = () => d.reload?.();
  return (
    <Modal title="Website contact form" onClose={onClose}>
      <p>Each enquiry sent through the firm website’s contact form is added here as a <b>New</b> PNC, and everyone at JD&amp;Co sees it in their attention centre until someone is assigned.</p>
      <p className="muted">In WordPress, open the contact form in Elementor › Actions After Submit › add <b>Webhook</b>, and paste the link into Webhook URL. Leave Advanced Data off or on; both work.</p>
      {made && <div className="card" role="status">
        <p><b>Link for {made.name}.</b> Copy it now: for safety Momentum keeps only a fingerprint of it, so it can’t be shown again. Anyone with this link can add PNCs, so keep it out of email and shared documents.</p>
        <p><code style={{ wordBreak: 'break-all' }}>{made.url}</code></p>
        <button className="btn sm" onClick={() => copyText(made.url, toast)}>Copy link</button>
      </div>}
      <Loaded state={d}>{x => (
        <DataTable rows={x.links} rowKey={l => l.id} empty="No links yet."
          columns={[
            { label: 'Name', render: l => <>{l.name}<div className="muted">Created {fmtDate(l.createdAt.slice(0, 10))}{l.createdByName ? ` by ${l.createdByName}` : ''}</div></> },
            { label: 'Status', render: l => l.active ? <Pill cls="ok">On</Pill> : <><Pill>Off</Pill><div className="muted">{fmtDate(l.revokedAt?.slice(0, 10))}{l.revokedByName ? ` by ${l.revokedByName}` : ''}</div></> },
            { label: 'Email list', render: l => l.emailMode === 'off' ? <span className="muted">Not added</span> : <>{x.emailBrands.find(b => b.id === l.emailBrand)?.name ?? l.emailBrand}<div className="muted">{l.emailMode === 'checkbox' ? 'If they tick the box' : 'Everyone (implied, 6 months)'}</div></> },
            { label: 'Enquiries', num: true, render: l => <>{l.uses}<div className="muted">{l.lastUsedAt ? `last ${fmtDateTime(l.lastUsedAt)}` : 'none yet'}</div></> },
            { label: '', render: l => <div className="acts-cell">{l.active && <button className="btn sm ghost" onClick={() => setEmailing(l)}>Email list</button>}{l.active && <button className="btn sm ghost" onClick={() => setOff(l)}>Switch off</button>}<DeleteRecord type="intake-link" id={l.id} onDone={reload} /></div> },
          ]} />
      )}</Loaded>
      <div className="form-actions"><button className="btn primary" onClick={() => setCreating(true)}>New link</button></div>
      {creating && <FormModal title="New website form link" size="narrow" submitLabel="Create link" fields={[{ k: 'name', l: 'Name', req: true, help: 'Which form uses it, e.g. jasminedayalaw.com contact form.' }]}
        initial={{ name: 'jasminedayalaw.com contact form' }} onClose={() => setCreating(false)}
        onSubmit={async v => { const r = await api.post<{ url: string }>('/api/web-intake/links', { name: v.name }); setMade({ name: v.name, url: r.url }); reload(); }} />}
      {emailing && <FormModal title={`Email list: ${emailing.name}`} onClose={() => setEmailing(null)}
        initial={{ emailMode: emailing.emailMode, emailBrand: emailing.emailBrand || 'jdco', emailWording: emailing.emailWording }}
        intro={<p style={{ marginTop: 0 }}>Optionally add people who send an enquiry to a brand’s email list too. The PNC is made either way.</p>}
        note="Express consent needs a tick box on the website form that isn’t ticked in advance, with wording that names the firm and says they can unsubscribe at any time. Implied consent from an enquiry lasts 6 months; Momentum reminds you before it ends. Nobody who unsubscribed is added back unless they tick the box."
        fields={[
          { k: 'emailMode', l: 'Add enquirers', t: 'select', blank: false, o: [['off', 'No'], ['checkbox', 'Only if they tick the email box (express consent)'], ['inquiry', 'Everyone who enquires (implied consent, 6 months)']] },
          { k: 'emailBrand', l: 'To the list of', t: 'select', blank: false, o: (d.data?.emailBrands ?? []).map(b => [b.id, b.name] as [string, string]), when: v => v.emailMode !== 'off' },
          { k: 'emailWording', l: 'Wording next to the box on the website', t: 'textarea', rows: 3, full: true, req: true, when: v => v.emailMode === 'checkbox', help: 'Paste it exactly: it’s kept as evidence. Name the field “Subscribe to newsletter” (or similar) in the form so Momentum can find it.' },
        ]}
        onSubmit={async v => { await api.put(`/api/web-intake/links/${emailing.id}/email`, { emailMode: v.emailMode, emailBrand: v.emailBrand ?? '', emailWording: v.emailWording ?? '' }); toast('Saved.'); reload(); }} />}
      {off && <Confirm title="Switch off this link?" label="Switch off" onClose={() => setOff(null)}
        text={<>The website will stop adding PNCs through <b>{off.name}</b>. Create a new link and put it in the form first if you’re replacing it.</>}
        onConfirm={async () => { await api.post(`/api/web-intake/links/${off.id}/revoke`, {}); toast('Link switched off.'); reload(); }} />}
    </Modal>
  );
}

export function PncDetail({ id }: { id: string }) {
  const d = useLoad(() => api.get<{ pnc: Pnc; attempts: Attempt[] }>(`/api/pncs/${id}`), [id]);
  const counsel = useLoad(() => api.get<{ counsel: { id: string; name: string; firm: string }[] }>('/api/counsel'), []);
  const toast = useToast();
  const [modal, setModal] = useState<'' | 'edit' | 'attempt' | 'referral' | 'convert' | 'summary'>('');
  const [summary, setSummary] = useState('');
  const [deleting, setDeleting] = useState(false);
  const { me } = useSession();
  const [candidates, setCandidates] = useState<{ id: string; lastName: string; firstName: string; dob: string; email: string }[]>([]);
  const lawyerOpts = (counsel.data?.counsel ?? []).map(l => [l.id, l.firm ? `${l.name} (${l.firm})` : l.name] as [string, string]);
  const lawyerName = (lid?: string | null) => counsel.data?.counsel.find(l => l.id === lid)?.name ?? '';
  return (
    <Loaded state={d}>{({ pnc: p, attempts }) => {
      const x = p.data;
      const consentOk = x.consentDate && x.consentLawyerId === x.receivingLawyerId;
      return (
        <>
          <PageHead title={p.name} sub={<><Status s={p.status} /> <Status s={p.urgency} /></>} crumb={<a href={href('pncs')}>← PNC tracker</a>}
            actions={<>{isOwner(me) && <button className="btn danger-ghost" onClick={() => setDeleting(true)}>Delete permanently</button>}{p.status !== 'Retained' && <button className="btn" onClick={() => setModal('edit')}>Edit intake</button>}</>} />
          {deleting && <Confirm title="Delete this PNC?" label="Delete PNC" onClose={() => setDeleting(false)}
            text={<>{p.name} will be deleted with the PNC’s contact attempts and status history. Calls stay in the call log, unlinked.{p.convertedClientId ? ' The client file opened from it is kept.' : ''} This can’t be undone. To keep the record, set the status to Closed instead.</>}
            onConfirm={async () => { await api.del(`/api/pncs/${p.id}`); toast('PNC deleted.'); go('pncs'); }} />}
          <section className="card">
            <div className="dl-h">Contact and source</div>
            <DefList items={[['Phone', p.phone ? <>{p.phone} <CallButton to={p.phone} pncId={p.id} onEnded={d.reload} /></> : ''], ['Email', p.email], ['Date of birth', x.dob ? fmtDate(x.dob) : ''], ['Address', x.address], ['Preferred contact', x.preferredContact], ['Source', x.source], ['Referred by', x.referrer]]} />
            <div className="dl-h">Intake</div>
            <DefList items={[['Case type', p.caseType], ['Date of loss', x.lossDate ? fmtDate(x.lossDate) : ''], ['Date they contacted us', x.firstContact ? fmtDate(x.firstContact) : ''], ['How they contacted us', methodText(x)], ['Intake call taken by', p.intakeName ?? (systemMade(p) ? <span className="muted">Not yet ({p.webLinkId ? 'website enquiry' : 'phone'})</span> : '')], ['Came in through', p.webLinkName ?? x.createdFrom ?? ''], ['Assigned staff', p.assignedName ?? ''], ['Opposing party', x.opposingParty], ['Jurisdiction (Province/State)', x.jurisdiction], ['Summary', <span style={{ whiteSpace: 'pre-wrap' }}>{x.summary}</span>]]} />
            {(x.propertyAddress || x.lendingCompany || x.loanAmountCents) && <><div className="dl-h">Lending and property</div>
              <DefList items={[['Property', x.propertyAddress], ['Company', x.lendingCompany], ['Loan amount', x.loanAmountCents ? money(x.loanAmountCents) : ''], ['Lender or borrower', x.lenderOrBorrower], ['Closing date', x.closingDate ? fmtDate(x.closingDate) : ''], ['Licence type', x.licenceType]]} /></>}
            <div className="dl-h">Follow-ups and dates</div>
            <DefList items={[['Next action', p.nextAction], ['Follow-up', p.followUp ? fmtDate(p.followUp) : ''], ['Meeting', x.meetingDate ? `${fmtDate(x.meetingDate)}${x.meetingTime ? ` at ${x.meetingTime}` : ''}` : ''], ['Limitation date', x.limitationDate ? fmtDate(x.limitationDate) : ''], ['Notice date', x.noticeDate ? fmtDate(x.noticeDate) : ''], ['Verified by', x.verifiedBy], ['Basis', x.verifiedBasis]]} />
          </section>
          <CallList pncId={p.id} />
          <section className="card"><h3>Contact attempts <button className="btn sm primary" onClick={() => setModal('attempt')}>Log attempt</button></h3>
            <DataTable rows={attempts} rowKey={a => a.id} empty="No contact attempts logged."
              columns={[
                { label: 'When', render: a => fmtDateTime(a.at) }, { label: 'Method', render: a => a.method }, { label: 'Outcome', render: a => a.outcome }, { label: 'Notes', render: a => a.notes || '—' },
                { label: 'Staff', render: a => a.direction === 'in' ? <><Pill cls="info">Inbound</Pill>{a.actorName && <div className="muted">{a.actorName}</div>}</> : a.historicalStaff ? <>{a.historicalStaff} <Pill>Imported</Pill><div className="muted">Imported by {a.actorName}</div></> : a.actorName },
              ]} />
          </section>
          <div className="cols2">
            <section className="card"><h3>Referral {p.status !== 'Retained' && <button className="btn sm" onClick={() => setModal('referral')}>Edit referral</button>}</h3>
              <DefList items={[['Receiving lawyer', lawyerName(x.receivingLawyerId)], ['Consent date', consentOk ? fmtDate(x.consentDate) : x.receivingLawyerId ? <span style={{ color: 'var(--bad)' }}>Needs dated consent for this lawyer</span> : ''], ['Consent evidence', x.consentEvidence], ['Outcome', x.referralOutcome], ['Fee review notes', x.feeNotes]]} />
              <div style={{ marginTop: 12 }}><button className="btn sm" onClick={async () => { try { setSummary((await api.get<{ text: string }>(`/api/pncs/${p.id}/referral-summary`)).text); setModal('summary'); } catch (e) { toast((e as Error).message); } }}>Prepare referral summary</button></div>
              <p className="note">Preparing or copying a summary sends nothing. Fee fields record a lawyer’s review; Momentum doesn’t check fee compliance.</p>
            </section>
            <section className="card"><h3>Open a client file</h3>
              {p.convertedMatterId ? <p style={{ marginTop: 0 }}>Converted to a client file. <a href={href(`client/${p.convertedClientId}`)}>Open the client</a>. Retainer signed {fmtDate(x.retainerDate)}.</p>
                : p.status === 'Referred' ? <p className="muted" style={{ margin: 0 }}>This PNC was referred out.</p>
                : <><p className="muted" style={{ marginTop: 0 }}>Record the signed retainer, retainer date, responsible lawyer and a unique file number. The intake and contact history are kept, and the file is added to the file chart (Active).</p><button className="btn accent" onClick={() => { setCandidates([]); setModal('convert'); }}>Convert to client file</button></>}
            </section>
          </div>

          {modal === 'edit' && <PncForm pnc={p} onClose={() => setModal('')} onSaved={() => d.reload()} />}
          {modal === 'attempt' && <FormModal title="Log contact attempt" size="narrow" onClose={() => setModal('')}
            initial={{ at: new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) }}
            fields={[{ k: 'at', l: 'Actual date and time', t: 'datetime', req: true }, { k: 'method', l: 'Method', t: 'select', req: true, o: ATTEMPT_METHODS }, { k: 'outcome', l: 'Outcome', t: 'select', req: true, o: ATTEMPT_OUTCOMES }, { k: 'notes', l: 'Notes', t: 'textarea' }]}
            onSubmit={async v => { await api.post(`/api/pncs/${p.id}/attempts`, { at: new Date(v.at).toISOString(), method: v.method, outcome: v.outcome, notes: v.notes ?? '' }); toast('Attempt logged.'); d.reload(); }} />}
          {modal === 'referral' && <FormModal title="Referral" size="narrow" onClose={() => setModal('')} initial={{ ...x, markReferred: p.status === 'Referred' }}
            fields={[
              { k: 'receivingLawyerId', l: 'Receiving lawyer', t: 'select', o: lawyerOpts, full: true },
              { k: 'consentDate', l: 'Consent date', t: 'date', help: 'Consent must name this specific lawyer.' }, { k: 'consentEvidence', l: 'Consent evidence' },
              { k: 'referralOutcome', l: 'Outcome', t: 'select', o: ['Pending', 'Accepted', 'Declined'] }, { k: 'referralReason', l: 'Outcome reason' },
              { k: 'feeNotes', l: 'Fee review notes', t: 'textarea' }, { k: 'markReferred', l: 'Status', t: 'check', cl: 'Referral accepted; mark this PNC as Referred' },
            ]}
            onSubmit={async v => {
              const r = await api.patch<{ consentCleared: boolean }>(`/api/pncs/${p.id}/referral`, { receivingLawyerId: v.receivingLawyerId || null, consentDate: v.consentDate ?? '', consentEvidence: v.consentEvidence ?? '', referralOutcome: v.referralOutcome ?? '', referralReason: v.referralReason ?? '', feeNotes: v.feeNotes ?? '', markReferred: !!v.markReferred, rev: p.rev });
              toast(r.consentCleared ? 'The lawyer changed, so the earlier consent was cleared. Record fresh consent.' : 'Referral saved.'); d.reload();
            }} />}
          {modal === 'summary' && <Modal title="Referral summary" onClose={() => setModal('')} footer={<><button className="btn" onClick={() => copyText(summary, toast)}>Copy</button><button className="btn ghost" onClick={() => setModal('')}>Close</button></>}>
            <textarea readOnly rows={16} value={summary} aria-label="Referral summary" style={{ width: '100%', font: 'inherit', padding: 10, border: '1px solid var(--line)', borderRadius: 8 }} />
            <p className="note">Nothing has been sent. Copy this into your own email if you choose to send it.</p>
          </Modal>}
          {modal === 'convert' && <FormModal title="Convert to client file" size="narrow" onClose={() => setModal('')} submitLabel="Open client file"
            initial={{ caseType: p.caseType, lawyerId: lawyerOpts.find(([, n]) => n.startsWith('Jasmine Daya'))?.[0] ?? '' }}
            intro={candidates.length ? <div className="warnbox">{candidates.length === 1 ? 'An existing client looks' : `${candidates.length} existing clients look`} like a match. Choose one to link, or create a new client.</div> : null}
            fields={[
              ...((['Not retained', 'Closed'].includes(p.status) || x.nonRetainerSent) ? [{ k: 'conflictReviewed', l: 'Prior status review', t: 'check', req: true, full: true, cl: 'I reviewed the non-retainer or closed-intake status' } as Field] : []),
              ...(candidates.length ? [{ k: 'linkClientId', l: 'Possible existing client', t: 'select', req: true, full: true, blank: 'Choose an option', o: [...candidates.map(c => [c.id, `Link to ${c.lastName}, ${c.firstName} (DOB ${c.dob || '—'}, ${c.email || 'no email'})`] as [string, string]), ['new', 'Create a new client anyway'] as [string, string]] } as Field] : []),
              { k: 'retainerSigned', l: 'Signed retainer', t: 'check', req: true, cl: 'The retainer is signed' }, { k: 'retainerDate', l: 'Retainer date', t: 'date', req: true },
              { k: 'lawyerId', l: 'Responsible lawyer', t: 'select', req: true, o: lawyerOpts }, { k: 'fileNumber', l: 'File number', req: true },
              { k: 'caseType', l: 'Case type', t: 'select', req: true, o: CASE_TYPES },
            ]}
            onSubmit={async v => {
              try {
                const r = await api.post<{ clientId: string }>(`/api/pncs/${p.id}/convert`, { retainerSigned: !!v.retainerSigned, retainerDate: v.retainerDate, lawyerId: v.lawyerId, fileNumber: v.fileNumber, caseType: v.caseType, conflictReviewed: !!v.conflictReviewed, linkClientId: v.linkClientId && v.linkClientId !== 'new' ? v.linkClientId : null, createNewClient: v.linkClientId === 'new', rev: p.rev });
                toast('Client file opened.'); go(`client/${r.clientId}`);
              } catch (e) {
                if (e instanceof ApiError && e.status === 409 && Array.isArray(e.data.candidates)) { setCandidates(e.data.candidates as typeof candidates); throw new Error('This person may already be a client. Choose one to link below, or choose to create a new client, then select Open client file again.'); }
                throw e;
              }
            }} />}
        </>
      );
    }}</Loaded>
  );
}

