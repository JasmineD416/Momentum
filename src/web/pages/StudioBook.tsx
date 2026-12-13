import { useState } from 'react';
import { PUB_FILE_CATEGORIES, PUB_FORMAT_STATUSES, PUB_FORMATS, PUB_MARKETPLACES, PUB_PRIORITIES, PUB_STATUS_NAMES, PUB_STATUSES, PUB_UNASSIGNED_OK } from '../../shared/constants';
import { api, devUser } from '../api';
import { DeleteRecord } from '../DeleteRecord';
import { businessToday, fmtDate, fmtDateTime, money } from '../format';
import { go, href } from '../router';
import { isAdmin, useSession } from '../session';
import { Confirm, DefList, Empty, FormModal, Loaded, Modal, Pill, useLoad, useToast, type Field } from '../ui';
import { CoverButton, Dot, edLabel, jurisdiction, people, PriorityPill, StatusPill, StudioHead, useMeta, vLabel, type Ed } from './Studio';

/** One edition's workspace: Overview | Versions & Feedback (each version with its feedback) | Publication Checklist | KDP Details | Activity. */

type File = { id: string; category: string; revision: number | null; fileName: string; contentType: string; size: number; link: string; note: string; uploadedAt: string; uploadedByName: string | null };
type Feedback = { id: string; parentId: string | null; kind: 'comment' | 'revision'; authorId: string; authorName: string; body: string; fileId: string | null; fileRevision: number | null; assigneeId: string | null;
  assigneeName: string | null; dueDate: string; priority: string; resolvedAt: string | null; resolvedByName: string | null; resolution: string; createdAt: string; editedAt: string | null; edits: number; link: string; attachName: string; attachSize: number };
type Check = { id: string; item: string; phase: 'pre' | 'post'; format: string; ownerId: string | null; ownerName: string | null; state: 'open' | 'done' | 'na'; note: string; doneByName: string | null; doneAt: string | null };
type Format = { id: string; format: string; isbn: string; asin: string; marketplace: string; priceCents: number | null; currency: string; submittedOn: string; publishedOn: string; url: string; status: string; rev: number };
type Approval = { id: string; fileId: string; approvedByName: string; approvedAt: string; note: string; revokedAt: string | null; revokedReason: string; revision: number; fileName: string };
type Workspace = {
  edition: Ed; files: File[]; feedback: Feedback[]; checklist: Check[]; formats: Format[]; approvals: Approval[]; activity: { id: number; at: string; kind: string; detail: string; actorName: string | null }[];
  editions: { id: string; code: string; number: number; status: string; releaseDate: string; archivedAt: string | null }[]; versions: { id: string; code: string; country: string; region: string; latestEditionId: string | null }[];
  canApprove: boolean; roles: { authorId: string | null; authorName: string; productionId: string | null; productionName: string };
};

const TABS = [['', 'Overview'], ['files', 'Versions & Feedback'], ['checklist', 'Publication Checklist'], ['kdp', 'KDP Details'], ['activity', 'Activity']] as const;
const catName = (c: string) => PUB_FILE_CATEGORIES.find(x => x[0] === c)?.[1] ?? c;
const size = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n ? `${Math.max(1, Math.round(n / 1024))} KB` : '');

export function StudioBook({ id, tab = '' }: { id: string; tab?: string }) {
  const ws = useLoad(() => api.get<Workspace>(`/api/studio/editions/${id}`), [id]);
  const meta = useMeta(), toast = useToast();
  const { me } = useSession();
  const [modal, setModal] = useState<'' | 'status' | 'details' | 'archive'>('');
  const reload = () => { ws.reload(); window.dispatchEvent(new Event('momentum:studio')); };
  return (
    <Loaded state={ws}>{w => {
      const e = w.edition, today = businessToday();
      const ppl = people(meta.data);
      return (
        <>
          <StudioHead title={e.title} sub={<>{e.seriesName ?? 'Standalone'} · {e.code}</>}
            actions={!e.archivedAt ? <><button className="btn" onClick={() => setModal('details')}>Edit details</button><button className="btn primary" onClick={() => setModal('status')}>Change status</button></>
              : isAdmin(me) ? <><button className="btn" onClick={async () => { await api.post(`/api/studio/editions/${e.id}/restore`); toast('Edition restored.'); reload(); }}>Restore edition</button><DeleteRecord type="edition" id={e.id} small={false} onDone={() => { window.dispatchEvent(new Event('momentum:studio')); location.hash = href('studio-shelf'); }} /></> : undefined} />
          {e.archivedAt && <div className="qcard"><div className="lbl">Archived</div><p style={{ margin: '6px 0 0' }}>This edition is archived ({fmtDate(e.archivedAt)}). Its files and history are kept.</p></div>}
          <section className="card ps-head" style={{ borderTopColor: e.accent || 'var(--ps-purple)' }}>
            <div className="ps-cover-wrap">
              {e.coverFileId ? <img className="ps-cover" src={`/api/studio/files/${e.coverFileId}`} alt={`Cover of ${e.title}`} /> : <div className="ps-cover ps-thumb-blank" style={{ background: e.accent || 'var(--ps-purple)' }}>{e.bookCode}</div>}
              {!e.archivedAt && <CoverButton editionId={e.id} has={!!e.coverFileId} onDone={reload} />}
            </div>
            <DefList items={[
              ['Series', <><Dot c={e.accent} /> {e.seriesName ?? 'Standalone'}</>], ['Jurisdiction', jurisdiction(e)], ['Edition', `${edLabel(e.number)} (${e.code})`], ['Status', <StatusPill s={e.status} />],
              ['Next action', e.ownerName ?? (PUB_UNASSIGNED_OK.includes(e.status) ? 'Assign after review' : '—')], ['Priority', <PriorityPill p={e.priority} />],
              ['Due', e.dueDate ? <span className={e.dueDate < today ? 'err' : ''}>{fmtDate(e.dueDate)}</span> : ''], ['Manuscript', <>{vLabel(e.manuscriptRev)}{e.approvedFileId && <> <Pill cls="ok">Approved</Pill></>}</>],
            ]} />
          </section>
          {e.confirmNote && <div className="qcard ps-setup"><div className="lbl">To confirm</div><p style={{ margin: '6px 0 0' }}>{e.confirmNote}</p></div>}
          <div className="tabs" role="tablist">{TABS.map(([t, n]) => (
            <button key={t} type="button" role="tab" aria-selected={(tab === 'feedback' ? 'files' : tab) === t} className={(tab === 'feedback' ? 'files' : tab) === t ? 'on' : ''} onClick={() => go(`studio-book/${e.id}${t ? `/${t}` : ''}`)}>
              {n}{t === 'files' && w.feedback.some(f => !f.parentId && !f.resolvedAt) ? ` (${w.feedback.filter(f => !f.parentId && !f.resolvedAt).length})` : ''}
            </button>
          ))}</div>
          {tab === '' && <Overview w={w} />}
          {(tab === 'files' || tab === 'feedback') && <VersionsTab w={w} reload={reload} />}
          {tab === 'checklist' && <ChecklistTab w={w} reload={reload} />}
          {tab === 'kdp' && <KdpTab w={w} reload={reload} />}
          {tab === 'activity' && <section className="card"><h2>Activity</h2><p className="note" style={{ marginTop: 0 }}>Every status, assignment, file, approval and publication change, in order. This log can’t be edited.</p>
            <ul className="ps-list">{w.activity.map(a => <li key={a.id}><b>{a.kind}</b>: {a.detail}<div className="muted">{a.actorName ?? 'Momentum'} · {fmtDateTime(a.at)}</div></li>)}</ul></section>}

          {modal === 'status' && <FormModal title={`Change status: ${e.code}`} onClose={() => setModal('')} initial={{ status: e.status, ownerId: '' }}
            intro={<p className="note" style={{ marginTop: 0 }}>Each status hands the next action to its usual person unless you choose someone. To approve, use Approve on Versions &amp; Feedback.</p>}
            fields={[
              { k: 'status', l: 'Status', t: 'select', blank: false, full: true, o: PUB_STATUSES.filter(s => s[0] !== 'Approved for Publication').map(([s, role]) => [s, `${s}${role ? ` (next: ${role === 'author' ? w.roles.authorName : w.roles.productionId ? w.roles.productionName : 'production'})` : ''}`] as [string, string]) },
              { k: 'ownerId', l: 'Next-action owner', t: 'select', blank: 'Usual person for this status', full: true, o: ppl },
              { k: 'reason', l: 'Note or reason', t: 'textarea', rows: 2, help: isAdmin(me) ? 'Required if you’re making an exception to a KDP or publication check.' : 'Optional.' },
            ]}
            onSubmit={async v => { await api.post(`/api/studio/editions/${e.id}/status`, { rev: e.rev, status: v.status, ...(v.ownerId ? { ownerId: v.ownerId } : {}), reason: v.reason ?? '' }); toast('Status updated.'); reload(); }} />}
          {modal === 'details' && <FormModal title={`Edit details: ${e.code}`} onClose={() => setModal('')}
            initial={{ ...e, ownerId: e.ownerId ?? '', legalReviewerId: e.legalReviewerId ?? '', updateRequired: !!e.updateRequired }}
            note={<>{isAdmin(me) && <button type="button" className="btn sm ghost" style={{ color: 'var(--bad)' }} onClick={() => setModal('archive')}>Archive this edition</button>}<DeleteRecord type="edition" id={e.id} onDone={() => { setModal(''); window.dispatchEvent(new Event('momentum:studio')); location.hash = href('studio-shelf'); }} /></>}
            fields={[
              { k: 'h1', l: 'Workflow', t: 'h' },
              { k: 'ownerId', l: 'Next-action owner', t: 'select', o: ppl, blank: PUB_UNASSIGNED_OK.includes(e.status) ? 'No one yet' : '—' }, { k: 'priority', l: 'Priority', t: 'select', blank: false, o: PUB_PRIORITIES },
              { k: 'dueDate', l: 'Due date', t: 'date' }, { k: 'targetRelease', l: 'Target release', t: 'date' }, { k: 'releaseDate', l: 'Actual release', t: 'date' },
              { k: 'confirmNote', l: 'Still to confirm', full: true, help: 'Clear this once the title, status and edition are confirmed.' },
              { k: 'h2', l: 'Book details (copied to new editions)', t: 'h' },
              { k: 'description', l: 'Book description', t: 'textarea', rows: 3 }, { k: 'authorBio', l: 'Author bio', t: 'textarea', rows: 2 },
              { k: 'keywords', l: 'Keywords', full: true }, { k: 'categories', l: 'Categories', full: true }, { k: 'notes', l: 'Notes', t: 'textarea', rows: 2 },
              ...(e.legal ? [
                { k: 'h3', l: 'Legal review', t: 'h' } as Field, { k: 'legalReviewerId', l: 'Legal reviewer', t: 'select', o: ppl } as Field, { k: 'lawCurrentAsOf', l: 'Law current as of', t: 'date' } as Field,
                { k: 'lastReview', l: 'Last review', t: 'date' } as Field, { k: 'nextReview', l: 'Next review', t: 'date', help: 'The reviewer is reminded two weeks before.' } as Field,
                { k: 'updateRequired', l: 'Update required', t: 'check', cl: 'The law has changed; this edition needs updating' } as Field,
              ] : []),
            ]}
            onSubmit={async v => {
              await api.patch(`/api/studio/editions/${e.id}`, {
                rev: e.rev, priority: v.priority, ownerId: v.ownerId || null, dueDate: v.dueDate || '', targetRelease: v.targetRelease || '', releaseDate: v.releaseDate || '', confirmNote: v.confirmNote ?? '',
                description: v.description ?? '', authorBio: v.authorBio ?? '', keywords: v.keywords ?? '', categories: v.categories ?? '', notes: v.notes ?? '',
                legalReviewerId: v.legalReviewerId || null, lawCurrentAsOf: v.lawCurrentAsOf || '', lastReview: v.lastReview || '', nextReview: v.nextReview || '', updateRequired: !!v.updateRequired,
              });
              toast('Saved.'); reload();
            }} />}
          {modal === 'archive' && <ArchiveEdition e={e} onClose={() => setModal('')} onDone={() => { toast('Edition archived.'); go('studio-shelf'); }} />}
        </>
      );
    }}</Loaded>
  );
}

function ArchiveEdition({ e, onClose, onDone }: { e: Ed; onClose: () => void; onDone: () => void }) {
  return <FormModal title={`Archive ${e.code}?`} size="narrow" onClose={onClose} submitLabel="Archive"
    intro={<p style={{ marginTop: 0 }}>The edition is hidden from the Studio. Nothing is deleted: its files, feedback and history are kept and an administrator can restore it.</p>}
    fields={[{ k: 'reason', l: 'Reason', req: true, full: true }]} onSubmit={async v => { await api.post(`/api/studio/editions/${e.id}/archive`, { reason: v.reason }); onDone(); }} />;
}

/* ---------------- Overview ---------------- */
function Overview({ w }: { w: Workspace }) {
  const e = w.edition, toast = useToast();
  const [creating, setCreating] = useState<'' | 'edition' | 'version'>('');
  const latest = (who: string | null) => w.feedback.filter(f => !f.parentId && !f.resolvedAt && f.authorId === who).at(-1);
  const approval = w.approvals.find(a => !a.revokedAt);
  const pre = w.checklist.filter(k => k.phase === 'pre'), done = pre.filter(k => k.state !== 'open').length;
  return (
    <div className="ps-two">
      <section className="card">
        <h2>Where it stands</h2>
        <DefList items={[
          ['Date assigned', e.assignedAt ? fmtDate(e.assignedAt) : ''], ['Target release', e.targetRelease ? fmtDate(e.targetRelease) : ''], ['Released', e.releaseDate ? fmtDate(e.releaseDate) : ''],
          ['Approval', approval ? `${vLabel(approval.revision)} approved by ${approval.approvedByName}, ${fmtDateTime(approval.approvedAt)}` : 'Not approved'],
          ['Readiness checklist', `${done} of ${pre.length} before KDP`], ['Open revision requests', String(w.feedback.filter(f => !f.parentId && f.kind === 'revision' && !f.resolvedAt).length)],
          [`${w.roles.authorName}’s latest open feedback`, latest(w.roles.authorId)?.body ?? ''], [`${w.roles.productionId ? w.roles.productionName : 'Production'}’s latest open feedback`, latest(w.roles.productionId)?.body ?? ''],
          ['Last activity', fmtDateTime(e.lastActivityAt)],
        ]} />
        {(e.description || e.keywords || e.categories || e.notes) && <><h3>Book details</h3><DefList items={[['Description', e.description], ['Author bio', e.authorBio], ['Keywords', e.keywords], ['Categories', e.categories], ['Notes', e.notes]]} /></>}
        {!!e.legal && <><h3>Legal review</h3><p className="note" style={{ marginTop: 0 }}>These dates record review; they don’t verify that the law is current.</p>
          <DefList items={[['Law current as of', e.lawCurrentAsOf ? fmtDate(e.lawCurrentAsOf) : ''], ['Last review', e.lastReview ? fmtDate(e.lastReview) : ''], ['Next review', e.nextReview ? fmtDate(e.nextReview) : ''], ['Update required', e.updateRequired ? <Pill cls="bad">Yes</Pill> : 'No']]} /></>}
      </section>
      <section className="card">
        <h2>Editions of {e.versionCode}</h2>
        <ul className="ps-list">{w.editions.map(x => <li key={x.id}>{x.id === e.id ? <b>{x.code}</b> : <a href={href(`studio-book/${x.id}`)}>{x.code}</a>} · {edLabel(x.number)} <StatusPill s={x.status} />{x.releaseDate && <span className="muted"> Released {fmtDate(x.releaseDate)}</span>}{x.archivedAt && <span className="muted"> (archived)</span>}</li>)}</ul>
        <button className="btn sm" onClick={() => setCreating('edition')}>Create new edition</button>
        <h2 style={{ marginTop: 20 }}>Versions of {e.bookCode}</h2>
        <ul className="ps-list">{w.versions.map(v => <li key={v.id}>{v.id === e.versionId ? <b>{v.code}</b> : v.latestEditionId ? <a href={href(`studio-book/${v.latestEditionId}`)}>{v.code}</a> : v.code} <span className="muted">{jurisdiction(v)}</span></li>)}</ul>
        <button className="btn sm" onClick={() => setCreating('version')}>Add jurisdictional version</button>
      </section>
      {creating === 'edition' && <Confirm title={`Create edition ${Math.max(...w.editions.map(x => x.number)) + 1} of ${e.versionCode}?`} label="Create edition" onClose={() => setCreating('')}
        text="The new edition gets a fresh workflow, approval and checklist; its description, keywords and categories are copied. Every earlier edition keeps its files, feedback and listings."
        onConfirm={async () => { const r = await api.post<{ id: string }>(`/api/studio/versions/${e.versionId}/editions`, { status: 'Concept / Planned' }); toast('New edition created.'); go(`studio-book/${r.id}`); }} />}
      {creating === 'version' && <FormModal title={`Add a version of ${e.bookCode}`} size="narrow" onClose={() => setCreating('')} initial={{ country: e.country === 'US' ? 'CA' : 'US', status: 'In development' }}
        intro={<p className="note" style={{ marginTop: 0 }}>A separate record with its own first edition and workflow; this version isn’t changed.</p>}
        fields={[{ k: 'country', l: 'Country', t: 'select', blank: false, o: [['CA', 'Canada'], ['US', 'United States']] }, { k: 'region', l: 'Province / state', help: 'Optional 2-letter code.' },
          { k: 'status', l: 'Starting status', t: 'select', blank: false, o: PUB_STATUS_NAMES.filter(s => !['Approved for Publication', 'Submitted to KDP', 'Published'].includes(s)) }]}
        onSubmit={async v => { const r = await api.post<{ editionId: string }>(`/api/studio/books/${e.bookId}/versions`, { ...v, region: v.region ?? '' }); toast('Version created.'); go(`studio-book/${r.editionId}`); }} />}
    </div>
  );
}

/* ---------------- Versions and feedback ---------------- */
// Each manuscript version (V01, V02…) has its own card with the feedback about it underneath. Messages can carry a link and a document.
const DOC_ACCEPT = '.doc,.docx,.pdf,.jpg,.jpeg,.png,.gif,.webp,.heic,.rtf,.txt,.pptx,.xlsx,.zip';
type Compose = { fileId: string | null; label: string } | { parent: Feedback };

function VersionsTab({ w, reload }: { w: Workspace; reload: () => void }) {
  const meta = useMeta(), toast = useToast();
  const { me } = useSession();
  const [adding, setAdding] = useState<'' | 'file' | 'link'>(''), [approving, setApproving] = useState<File | null>(null);
  const [compose, setCompose] = useState<Compose | null>(null), [resolving, setResolving] = useState<Feedback | null>(null), [editing, setEditing] = useState<Feedback | null>(null);
  const [history, setHistory] = useState<{ f: Feedback; items: { body: string; replacedAt: string; replacedByName: string }[] } | null>(null);
  const e = w.edition, ppl = people(meta.data), live = !e.archivedAt;
  const current = w.files.find(f => f.revision === e.manuscriptRev && f.revision);
  const versions = w.files.filter(f => f.revision);
  const others = w.files.filter(f => !f.revision);
  const top = w.feedback.filter(f => !f.parentId);
  const versionIds = new Set(versions.map(f => f.id));
  const general = top.filter(f => !f.fileId || !versionIds.has(f.fileId)).reverse();
  const otherRole = me.id === w.roles.authorId ? w.roles.productionId : w.roles.authorId;
  const designer = w.roles.productionId ? w.roles.productionName : 'production';
  const sendOpts: [string, string][] = [['', 'Keep the status as it is'], ['review', `Send to ${w.roles.authorName} for review`], ['production', `Submit to ${designer} (manuscript submitted)`]];
  const mentionHelp = `Type @ and a first name to notify someone, e.g. @${(meta.data?.people?.find(p => p.id !== me.id)?.name ?? 'Name').split(' ')[0]}.`;
  const extras: Field[] = [
    { k: 'link', l: 'Link (optional)', t: 'url', full: true, help: 'A Box, Google Drive or other HTTPS link, e.g. marked-up pages or a reference.' },
    { k: 'doc', l: 'Document (optional)', t: 'file', full: true, accept: DOC_ACCEPT, help: 'e.g. a marked-up PDF or Word file with the changes. Up to 20 MB.' },
  ];

  /** Save the message, then its document if one was chosen. */
  const send = async (payload: Record<string, unknown>, doc: unknown) => {
    const d = doc as globalThis.File | undefined;
    if (d && d.size > 20 * 1024 * 1024) throw new Error('Documents can be up to 20 MB. Add a Box link instead.');
    const r = await api.post<{ id: string }>(`/api/studio/editions/${e.id}/feedback`, payload);
    if (d) {
      try { await api.upload(`/api/studio/feedback/${r.id}/attachment`, d); }
      catch (x) { reload(); setCompose(null); toast(`Your message was saved, but the document didn’t upload: ${(x as Error).message} Use Attach a document on the message to try again.`); return false; }
    }
    return true;
  };

  const attachOnly = async (f: Feedback, file: globalThis.File) => {
    try { await api.upload(`/api/studio/feedback/${f.id}/attachment`, file); toast('Document attached.'); reload(); } catch (x) { toast((x as Error).message); }
  };

  const extrasOf = (f: Feedback) => (f.link || f.attachName) ? <div className="ps-attach">
    {f.link && <a href={f.link} target="_blank" rel="noreferrer noopener">Link ↗</a>}
    {f.attachName && <a href={`/api/studio/feedback/${f.id}/attachment`} target="_blank" rel="noreferrer">Document: {f.attachName}{f.attachSize ? ` (${size(f.attachSize)})` : ''}</a>}
  </div> : null;

  const attachButton = (f: Feedback) => f.authorId === me.id && live ? <label className="btn sm ghost">{f.attachName ? 'Replace document' : 'Attach a document'}
    <input type="file" hidden accept={DOC_ACCEPT} onChange={ev => { const file = ev.target.files?.[0]; ev.target.value = ''; if (file) attachOnly(f, file); }} /></label> : null;

  const thread = (list: Feedback[]) => <ul className="ps-thread">{list.map(f => {
    const replies = w.feedback.filter(r => r.parentId === f.id);
    return (
      <li key={f.id} className={`ps-msg${f.resolvedAt ? ' resolved' : ''}${f.kind === 'revision' ? ' task' : ''}`}>
        <div className="ps-msg-h"><b>{f.authorName}</b> <span className="muted">{fmtDateTime(f.createdAt)}{f.editedAt ? ' · edited' : ''}</span>
          {f.kind === 'revision' && <Pill cls="bad">Changes requested</Pill>}{f.resolvedAt ? <Pill cls="ok">Resolved</Pill> : <Pill cls="warn">Open</Pill>}</div>
        <div className="ps-body">{f.body}</div>
        {extrasOf(f)}
        {f.kind === 'revision' && <div className="muted">For {f.assigneeName ?? '—'}{f.dueDate ? ` · due ${fmtDate(f.dueDate)}` : ''} · {f.priority} priority</div>}
        {f.resolvedAt && <div className="muted">Resolved by {f.resolvedByName} {fmtDateTime(f.resolvedAt)}{f.resolution ? `: ${f.resolution}` : ''}</div>}
        {replies.length > 0 && <ul className="ps-replies">{replies.map(r => <li key={r.id}><b>{r.authorName}</b> <span className="muted">{fmtDateTime(r.createdAt)}{r.editedAt ? ' · edited' : ''}</span><div className="ps-body">{r.body}</div>{extrasOf(r)}
          {r.authorId === me.id && live && <button type="button" className="linkish" onClick={() => setEditing(r)}>Edit</button>} <DeleteRecord type="pub-feedback" id={r.id} onDone={reload} />{r.edits > 0 && <> <button type="button" className="linkish" onClick={() => api.get(`/api/studio/feedback/${r.id}/history`).then(d => setHistory({ f: r, items: d.history }))}>Earlier wording</button></>}</li>)}</ul>}
        {live && <div className="row ps-msg-acts">
          <button type="button" className="btn sm" onClick={() => setCompose({ parent: f })}>Reply</button>
          {!f.resolvedAt ? <button type="button" className="btn sm" onClick={() => setResolving(f)}>Resolve</button>
            : <button type="button" className="btn sm ghost" onClick={async () => { await api.post(`/api/studio/feedback/${f.id}/reopen`); toast('Reopened.'); reload(); }}>Reopen</button>}
          {f.authorId === me.id && <button type="button" className="btn sm ghost" onClick={() => setEditing(f)}>Edit</button>}
          {attachButton(f)}
          {f.edits > 0 && <button type="button" className="btn sm ghost" onClick={() => api.get(`/api/studio/feedback/${f.id}/history`).then(d => setHistory({ f, items: d.history }))}>Earlier wording</button>}
          <DeleteRecord type="pub-feedback" id={f.id} onDone={reload} />
        </div>}
      </li>
    );
  })}</ul>;

  const fileCell = (f: File) => <>
    {f.fileName && f.size ? <><a href={`/api/studio/files/${f.id}`} target="_blank" rel="noreferrer">{f.fileName}</a> <span className="muted">{size(f.size)}</span> · <a href={`/api/studio/files/${f.id}?download=1`}>Download</a></> : null}
    {f.link && <div><a href={f.link} target="_blank" rel="noreferrer noopener">{f.fileName || 'Open link'} ↗</a></div>}
  </>;

  return (
    <>
      <section className="card">
        <div className="ps-series-head"><h2>Versions &amp; feedback</h2>{live && <div className="row"><button className="btn" onClick={() => setAdding('link')}>Add a link</button><button className="btn primary" onClick={() => setAdding('file')}>Upload file</button></div>}</div>
        <p className="note" style={{ marginTop: 0 }}>Each manuscript or interior upload is a new version (V01, V02…), shown newest first with its feedback underneath. Earlier versions are never replaced, and a new version withdraws any approval. Requests for changes must be resolved before approval. Up to 20 MB per file; for larger files, add a Box link.</p>
        {current && w.canApprove && live && e.approvedFileId !== current.id && <div className="qcard ps-setup"><div className="lbl">Ready for your approval?</div>
          <p style={{ margin: '6px 0 8px' }}>The current version is <b>{vLabel(current.revision)}</b> ({current.fileName || 'link'}, uploaded {fmtDateTime(current.uploadedAt)}).</p>
          <button className="btn primary" onClick={() => setApproving(current)}>Approve {vLabel(current.revision)} for publication</button></div>}
        {!versions.length && <Empty>No versions uploaded yet. When {designer} uploads one, it appears here for your review.</Empty>}
      </section>

      {versions.map(f => {
        const fb = top.filter(x => x.fileId === f.id).reverse();
        const open = fb.filter(x => !x.resolvedAt).length;
        const isCurrent = f.revision === e.manuscriptRev;
        return (
          <section key={f.id} className={`card ps-vcard${isCurrent ? ' current' : ' ps-old'}`}>
            <div className="ps-series-head">
              <h2>{vLabel(f.revision)} <span className="muted" style={{ fontWeight: 400, fontSize: 14 }}>{catName(f.category)}</span>
                {f.id === e.approvedFileId && <> <Pill cls="ok">Approved</Pill></>}{isCurrent && <> <Pill cls="info">Current</Pill></>}{open > 0 && <> <Pill cls="warn">{open} open</Pill></>}</h2>
              {live && <button className="btn primary sm" onClick={() => setCompose({ fileId: f.id, label: vLabel(f.revision) })}>Give feedback on {vLabel(f.revision)}</button>}
            </div>
            <div className="ps-vfile">{fileCell(f)} <DeleteRecord type="pub-file" id={f.id} onDone={reload} /><div className="muted">Uploaded {fmtDateTime(f.uploadedAt)}{f.uploadedByName ? ` by ${f.uploadedByName}` : ''}</div>{f.note && <div className="ps-body">{f.note}</div>}</div>
            <h3 className="ps-fb-h">Feedback on {vLabel(f.revision)}</h3>
            {fb.length ? thread(fb) : <p className="muted" style={{ margin: 0 }}>No feedback on this version yet.</p>}
          </section>
        );
      })}

      {(general.length > 0 || live) && <section className="card">
        <div className="ps-series-head"><h2>General feedback</h2>{live && <button className="btn sm" onClick={() => setCompose({ fileId: null, label: 'this edition' })}>New message</button>}</div>
        <p className="note" style={{ marginTop: 0 }}>Messages about the edition as a whole rather than one version.</p>
        {general.length ? thread(general) : <Empty>No general feedback.</Empty>}
      </section>}

      {others.length > 0 && <section className="card">
        <h2>Other files</h2>
        <div className="tblwrap"><table>
          <thead><tr><th className="num">No.</th><th>Category</th><th>File</th><th>Uploaded</th><th>Note</th><th></th></tr></thead>
          <tbody>{others.map((f, i) => <tr key={f.id}><td className="num"><strong className="rowno">{i + 1}</strong></td><td>{catName(f.category)}</td><td>{fileCell(f)}</td><td>{fmtDateTime(f.uploadedAt)}<div className="muted">{f.uploadedByName}</div></td><td>{f.note || <span className="muted">—</span>}</td><td><DeleteRecord type="pub-file" id={f.id} onDone={reload} /></td></tr>)}</tbody>
        </table></div>
      </section>}

      <section className="card">
        <h2>Approval history</h2>
        {!w.approvals.length ? <Empty>No approvals yet. Approval is given by {w.roles.authorName}, on the exact current version.</Empty> : <ul className="ps-list">{w.approvals.map(a => (
          <li key={a.id}><b>{vLabel(a.revision)}</b> {a.fileName} approved by {a.approvedByName}, {fmtDateTime(a.approvedAt)} {a.revokedAt ? <Pill>Withdrawn</Pill> : <Pill cls="ok">Current</Pill>}
            {a.note && <div className="ps-body">{a.note}</div>}{a.revokedAt && <div className="muted">Withdrawn {fmtDateTime(a.revokedAt)}: {a.revokedReason}</div>}</li>
        ))}</ul>}
      </section>

      {compose && !('parent' in compose) && <FormModal title={`Feedback on ${compose.label}`} onClose={() => setCompose(null)} submitLabel="Send"
        initial={{ kind: me.id === w.roles.authorId ? 'revision' : 'comment', priority: 'Normal' }}
        fields={[
          { k: 'body', l: 'Comments', t: 'textarea', rows: 5, req: true, full: true, help: mentionHelp },
          { k: 'kind', l: 'Type', t: 'select', blank: false, o: [['revision', `Changes needed (a task for ${otherRole === w.roles.productionId ? designer : 'the other person'})`], ['comment', 'Comment only']] },
          { k: 'assigneeId', l: 'Who makes the changes', t: 'select', o: ppl, when: v => v.kind === 'revision', blank: 'The other person on this book' },
          { k: 'dueDate', l: 'Due', t: 'date', when: v => v.kind === 'revision' }, { k: 'priority', l: 'Priority', t: 'select', blank: false, o: PUB_PRIORITIES, when: v => v.kind === 'revision' },
          ...extras,
        ]}
        onSubmit={async v => {
          const ok = await send({ body: v.body, kind: v.kind, fileId: compose.fileId, link: (v.link ?? '').trim(), assigneeId: v.kind === 'revision' ? v.assigneeId || otherRole || null : null,
            dueDate: v.kind === 'revision' ? v.dueDate || '' : '', priority: v.priority || 'Normal' }, v.doc);
          if (ok) { toast(v.kind === 'revision' ? 'Feedback sent.' : 'Comment added.'); reload(); }
        }} />}
      {compose && 'parent' in compose && <FormModal title={`Reply to ${compose.parent.authorName}`} onClose={() => setCompose(null)} submitLabel="Reply"
        fields={[{ k: 'body', l: 'Reply', t: 'textarea', rows: 4, req: true, full: true }, ...extras]}
        onSubmit={async v => { const ok = await send({ body: v.body, parentId: compose.parent.id, link: (v.link ?? '').trim() }, v.doc); if (ok) { toast('Reply added.'); reload(); } }} />}
      {resolving && <FormModal title="Resolve" size="narrow" onClose={() => setResolving(null)} submitLabel="Resolve"
        intro={resolving.kind === 'revision' ? <p className="note" style={{ marginTop: 0 }}>When every request for changes is resolved, the edition goes back to {w.roles.authorName} for review.</p> : undefined}
        fields={[{ k: 'resolution', l: 'Resolution note', t: 'textarea', rows: 3, help: 'What was done, e.g. “Fixed in V03.”' }]}
        onSubmit={async v => { await api.post(`/api/studio/feedback/${resolving.id}/resolve`, { resolution: v.resolution ?? '' }); toast('Resolved.'); reload(); }} />}
      {editing && <FormModal title="Edit message" size="narrow" onClose={() => setEditing(null)} initial={{ body: editing.body }} fields={[{ k: 'body', l: 'Message', t: 'textarea', rows: 5, req: true }]}
        note="The earlier wording is kept and can be viewed." onSubmit={async v => { await api.patch(`/api/studio/feedback/${editing.id}`, { body: v.body }); toast('Message updated.'); reload(); }} />}
      {history && <Modal title="Earlier wording" onClose={() => setHistory(null)}><ul className="ps-list">{history.items.map((h, i) => <li key={i}><div className="ps-body">{h.body}</div><div className="muted">Replaced by {h.replacedByName} · {fmtDateTime(h.replacedAt)}</div></li>)}</ul></Modal>}
      {adding === 'file' && <FormModal title="Upload a file" onClose={() => setAdding('')} initial={{ category: 'working', send: '' }}
        fields={[{ k: 'file', l: 'File', t: 'file', req: true, full: true, accept: '.doc,.docx,.pdf,.epub,.jpg,.jpeg,.png,.gif,.webp,.heic,.svg,.ai,.eps,.zip,.rtf,.pptx,.xlsx' },
          { k: 'category', l: 'Category', t: 'select', blank: false, o: PUB_FILE_CATEGORIES.map(c => [c[0], `${c[1]}${c[2] ? ' (new version)' : ''}`] as [string, string]) },
          { k: 'send', l: 'Then', t: 'select', blank: false, o: sendOpts }, { k: 'note', l: 'Note', t: 'textarea', rows: 2, help: 'e.g. “Please review chapter 4.” Feedback goes under the version once it’s uploaded.' }]}
        onSubmit={async v => {
          const file = v.file as globalThis.File;
          const r = await uploadWithNote(`/api/studio/editions/${e.id}/files?category=${encodeURIComponent(v.category)}&send=${encodeURIComponent(v.send ?? '')}`, file, (v.note ?? '').trim());
          toast(r.revision ? `Uploaded as ${vLabel(r.revision)}.` : 'File uploaded.'); reload();
        }} />}
      {adding === 'link' && <FormModal title="Add a link" onClose={() => setAdding('')} initial={{ category: 'working', send: '' }}
        fields={[{ k: 'link', l: 'Link (Box or other secure storage)', t: 'url', req: true, full: true }, { k: 'name', l: 'Name', full: true, help: 'e.g. Interior v3 (print).' },
          { k: 'category', l: 'Category', t: 'select', blank: false, o: PUB_FILE_CATEGORIES.map(c => [c[0], `${c[1]}${c[2] ? ' (new version)' : ''}`] as [string, string]) },
          { k: 'send', l: 'Then', t: 'select', blank: false, o: sendOpts }, { k: 'note', l: 'Note', t: 'textarea', rows: 2 }]}
        onSubmit={async v => { const r = await api.post(`/api/studio/editions/${e.id}/links`, { link: v.link, name: v.name ?? '', category: v.category, send: v.send ?? '', note: v.note ?? '' }); toast(r.revision ? `Added as ${vLabel(r.revision)}.` : 'Link added.'); reload(); }} />}
      {approving && <FormModal title={`Approve ${vLabel(approving.revision)} for publication`} size="narrow" submitLabel="Approve" onClose={() => setApproving(null)}
        intro={<p style={{ marginTop: 0 }}>You’re approving exactly <b>{approving.fileName || approving.link}</b>, uploaded {fmtDateTime(approving.uploadedAt)}. If a new version is uploaded later, this approval is withdrawn.</p>}
        fields={[{ k: 'note', l: 'Note (optional)', t: 'textarea', rows: 2 }]}
        onSubmit={async v => { await api.post(`/api/studio/editions/${e.id}/approve`, { fileId: approving.id, note: v.note ?? '' }); toast('Approved. The next action is with production.'); reload(); }} />}
    </>
  );
}

/** Upload a file with an optional note sent alongside it. */
async function uploadWithNote(path: string, file: globalThis.File, note: string) {
  if (!note) return api.upload<{ revision: number | null }>(path, file);
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name), 'x-file-note': encodeURIComponent(note.slice(0, 1000)) };
  if (import.meta.env.DEV && devUser.email) headers['x-dev-user'] = devUser.email;
  const res = await fetch(path, { method: 'POST', headers, body: file, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String((data as Record<string, unknown>).error || `The upload failed (${res.status}).`));
  return data as { revision: number | null };
}

/* ---------------- Publication checklist ---------------- */
function ChecklistTab({ w, reload }: { w: Workspace; reload: () => void }) {
  const meta = useMeta(), toast = useToast();
  const [editing, setEditing] = useState<Check | null>(null), [adding, setAdding] = useState(false);
  const ppl = people(meta.data);
  const group = (phase: 'pre' | 'post', title: string) => {
    const items = w.checklist.filter(k => k.phase === phase);
    return (
      <>
        <h3>{title}</h3>
        {!items.length ? <Empty>No items.</Empty> : <ul className="ps-check">{items.map(k => (
          <li key={k.id} className={k.state}>
            <span className="ps-box" aria-hidden="true">{k.state === 'done' ? '✓' : k.state === 'na' ? '–' : ''}</span>
            <span><b>{k.item}</b>{k.format && <span className="muted"> ({k.format})</span>}
              <div className="muted">{k.state === 'done' ? `Done by ${k.doneByName ?? '—'}, ${fmtDateTime(k.doneAt)}` : k.state === 'na' ? `Not applicable: ${k.note}` : 'Open'}{k.ownerName ? ` · owner ${k.ownerName}` : ''}{k.state === 'done' && k.note ? ` · ${k.note}` : ''}</div></span>
            {!w.edition.archivedAt && k.item !== 'Final author approval' && <button type="button" className="btn sm" onClick={() => setEditing(k)}>Update</button>}
            {k.item === 'Final author approval' && <span className="muted ps-small">Set by approving a file</span>}
          </li>
        ))}</ul>}
      </>
    );
  };
  return (
    <section className="card">
      <div className="ps-series-head"><h2>Publication checklist</h2>{!w.edition.archivedAt && <button className="btn" onClick={() => setAdding(true)}>Add item</button>}</div>
      <p className="note" style={{ marginTop: 0 }}>Every item before KDP must be done, or marked not applicable with a reason, before the edition can be submitted to KDP.</p>
      {group('pre', 'Before KDP submission')}{group('post', 'Submission and after')}
      {editing && <FormModal title={editing.item} size="narrow" onClose={() => setEditing(null)} initial={{ state: editing.state, note: editing.note, ownerId: editing.ownerId ?? '' }}
        fields={[{ k: 'state', l: 'Status', t: 'select', blank: false, o: [['open', 'Open'], ['done', 'Done'], ['na', 'Not applicable']] }, { k: 'ownerId', l: 'Owner', t: 'select', o: ppl },
          { k: 'note', l: 'Note', t: 'textarea', rows: 2, help: 'Required when not applicable.' }]}
        onSubmit={async v => { await api.patch(`/api/studio/checklist/${editing.id}`, { state: v.state, note: v.note ?? '', ownerId: v.ownerId || null }); toast('Checklist updated.'); reload(); }} />}
      {adding && <FormModal title="Add checklist item" size="narrow" onClose={() => setAdding(false)} initial={{ phase: 'pre' }}
        fields={[{ k: 'item', l: 'Item', req: true, full: true }, { k: 'format', l: 'Format', t: 'select', o: PUB_FORMATS, blank: 'All formats' },
          { k: 'phase', l: 'When', t: 'select', blank: false, o: [['pre', 'Before KDP submission'], ['post', 'Submission and after']] }, { k: 'ownerId', l: 'Owner', t: 'select', o: ppl }]}
        onSubmit={async v => { await api.post(`/api/studio/editions/${w.edition.id}/checklist`, { item: v.item, format: v.format ?? '', phase: v.phase, ownerId: v.ownerId || null }); toast('Item added.'); reload(); }} />}
    </section>
  );
}

/* ---------------- KDP details ---------------- */
function KdpTab({ w, reload }: { w: Workspace; reload: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState<Format | 'new' | null>(null);
  const fields: Field[] = [
    { k: 'format', l: 'Format', t: 'select', blank: false, o: PUB_FORMATS }, { k: 'status', l: 'Status', t: 'select', blank: false, o: PUB_FORMAT_STATUSES },
    { k: 'marketplace', l: 'Marketplace', t: 'select', blank: false, o: PUB_MARKETPLACES }, { k: 'isbn', l: 'ISBN' }, { k: 'asin', l: 'ASIN' },
    { k: 'priceCents', l: 'List price', t: 'money', nullable: true }, { k: 'currency', l: 'Currency', t: 'select', blank: false, o: ['USD', 'CAD'] },
    { k: 'submittedOn', l: 'Submitted to KDP', t: 'date' }, { k: 'publishedOn', l: 'Published', t: 'date' }, { k: 'url', l: 'Live Amazon link', t: 'url', full: true },
  ];
  return (
    <section className="card">
      <div className="ps-series-head"><h2>KDP details</h2>{!w.edition.archivedAt && <button className="btn primary" onClick={() => setEditing('new')}>Add format</button>}</div>
      <p className="note" style={{ marginTop: 0 }}>Recorded by hand; Momentum doesn’t connect to KDP. To mark the edition Published, each intended format needs status Live, the Amazon link and an ISBN or ASIN. Use “Not planned” for formats you won’t publish.</p>
      {!w.formats.length ? <Empty>No formats recorded yet.</Empty> : (
        <div className="tblwrap"><table>
          <thead><tr><th className="num">No.</th><th>Format</th><th>Status</th><th>Identifiers</th><th>Price</th><th>Submitted</th><th>Published</th><th>Listing</th><th /></tr></thead>
          <tbody>{w.formats.map((f, i) => (
            <tr key={f.id}><td className="num"><strong className="rowno">{i + 1}</strong></td><td><b>{f.format}</b><div className="muted">{f.marketplace}</div></td><td><Pill cls={f.status === 'Live' ? 'ok' : f.status === 'Submitted' ? 'info' : ''}>{f.status}</Pill></td>
              <td>{f.isbn && <div>ISBN {f.isbn}</div>}{f.asin && <div>ASIN {f.asin}</div>}{!f.isbn && !f.asin && <span className="muted">—</span>}</td>
              <td>{f.priceCents != null ? money(f.priceCents, f.currency) : '—'}</td><td>{f.submittedOn ? fmtDate(f.submittedOn) : '—'}</td><td>{f.publishedOn ? fmtDate(f.publishedOn) : '—'}</td>
              <td>{f.url ? <a href={f.url} target="_blank" rel="noreferrer noopener">Amazon ↗</a> : '—'}</td>
              <td>{!w.edition.archivedAt && <button type="button" className="btn sm" onClick={() => setEditing(f)}>Edit</button>}</td></tr>
          ))}</tbody>
        </table></div>
      )}
      {editing && <FormModal title={editing === 'new' ? 'Add format' : `Edit ${editing.format}`} onClose={() => setEditing(null)} fields={fields}
        initial={editing === 'new' ? { format: 'Kindle eBook', status: 'Planned', marketplace: 'Amazon.com', currency: 'USD' } : editing}
        onSubmit={async v => {
          const payload = { format: v.format, status: v.status, marketplace: v.marketplace, isbn: (v.isbn ?? '').replace(/\s/g, ''), asin: (v.asin ?? '').trim(), priceCents: v.priceCents ?? null, currency: v.currency,
            submittedOn: v.submittedOn || '', publishedOn: v.publishedOn || '', url: v.url || '' };
          if (editing === 'new') await api.post(`/api/studio/editions/${w.edition.id}/formats`, payload);
          else await api.patch(`/api/studio/formats/${editing.id}`, { ...payload, rev: editing.rev });
          toast('KDP details saved.'); reload();
        }} />}
    </section>
  );
}
