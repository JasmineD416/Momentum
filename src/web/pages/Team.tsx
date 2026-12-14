import { useEffect, useState } from 'react';
import { ADMIN_TASK_STATUSES, BRANDS, DONE_TASK_STATUSES, PRIORITIES, TASK_STATUSES, WORK_TYPES } from '../../shared/constants';
import { api } from '../api';
import { businessToday, fmtDate, fmtDateTime } from '../format';
import { href } from '../router';
import { hasDiv, isAdmin, memberOptions, useSession } from '../session';
import { DataTable, Ext, FormModal, Loaded, Modal, PageHead, Pill, Status, useLoad, useToast } from '../ui';
import { DeleteRecord } from '../DeleteRecord';

type Task = { number?: number | null;
  id: string; title: string; brand: string; workType: string; assignees: { id: string; name: string }[]; assigneeIds: string[]; dueDate: string; priority: string; brief: string;
  creativeLink: string; publishedLink: string; status: string; campaignId: string | null; campaignName: string | null; approvedBy: string | null; approvedByName: string | null;
  approvedAt: string | null; completedAt: string | null; rev: number; feedbackCount: number; revisionNote: string | null;
};
const payloadOf = (t: Task) => ({ title: t.title, brand: t.brand, workType: t.workType, assigneeIds: t.assigneeIds, dueDate: t.dueDate, priority: t.priority, brief: t.brief, creativeLink: t.creativeLink, publishedLink: t.publishedLink, status: t.status, campaignId: t.campaignId });

const VIEWS = ['Active', 'Needs review', 'Needs revisions', 'Mine', 'Done', 'All'] as const;

export function TeamWorkspace() {
  const { me, members } = useSession();
  const toast = useToast();
  const list = useLoad(() => api.get<{ tasks: Task[] }>('/api/tasks'), []);
  const campaigns = useLoad(() => (hasDiv(me, 'marketing') ? api.get<{ campaigns: { id: string; name: string }[] }>('/api/marketing/campaigns') : Promise.resolve({ campaigns: [] })), []);
  const [view, setView] = useState<(typeof VIEWS)[number]>('Active');
  const [brand, setBrand] = useState('');
  const [editing, setEditing] = useState<Task | 'new' | null>(null);
  const [feedback, setFeedback] = useState<Task | null>(null);
  const admin = isAdmin(me), today = businessToday();
  const statusOpts = (cur?: string) => TASK_STATUSES.filter(s => admin || !ADMIN_TASK_STATUSES.includes(s) || s === cur);
  const quick = async (t: Task, status: string, msg: string) => {
    try { await api.patch(`/api/tasks/${t.id}`, { ...payloadOf(t), status, rev: t.rev }); toast(msg); list.reload(); } catch (e) { toast((e as Error).message); }
  };
  const locked = (t: Task) => !admin && ADMIN_TASK_STATUSES.includes(t.status);
  // Everyone active, plus anyone already on the item (so a person whose access was switched off can still be unticked).
  const assignable = (current: { id: string; name: string }[]): [string, string][] => {
    const opts = memberOptions(members);
    for (const a of current) if (!opts.some(([id]) => id === a.id)) opts.push([a.id, `${a.name} (access off)`]);
    return opts;
  };
  return (
    <>
      <PageHead title="Team workspace" sub="Team work and content across the brands. Administrators approve and publish. Keep client-specific notes in the JD Law file, not here."
        actions={<button className="btn primary" onClick={() => setEditing('new')}>Add work</button>} />
      <div className="tabs">{VIEWS.map(v => <button key={v} className={v === view ? 'on' : ''} onClick={() => setView(v)}>{v}</button>)}</div>
      <div className="toolbar"><select aria-label="Brand" value={brand} onChange={e => setBrand(e.target.value)}><option value="">All brands</option>{BRANDS.map(b => <option key={b}>{b}</option>)}</select></div>
      <Loaded state={list}>{d => {
        const rows = d.tasks.filter(t => (!brand || t.brand === brand) && (
          view === 'All' ? true : view === 'Done' ? DONE_TASK_STATUSES.includes(t.status) : view === 'Needs review' ? t.status === 'Ready for review' : view === 'Needs revisions' ? t.status === 'Needs revisions'
            : view === 'Mine' ? t.assigneeIds.includes(me.id) &&!DONE_TASK_STATUSES.includes(t.status) : !DONE_TASK_STATUSES.includes(t.status)));
        return (
          <DataTable rows={rows} rowKey={t => t.id} sort={t => t.title} empty={view === 'Needs review' ? 'Nothing is waiting for review.' : view === 'Needs revisions' ? 'Nothing has been sent back for revisions.' : 'No work here yet.'}
            search={{ placeholder: 'Search work', text: t => [t.title, t.brief, t.brand, t.workType, ...t.assignees.map(a => a.name)].join(' ') }}
            columns={[
              { label: 'Work', render: t => <><strong>{t.title}</strong><div className="muted">{[t.workType, t.brand].filter(Boolean).join(' · ')}{t.campaignId && <> · <a href={href(`campaign/${t.campaignId}`)}>{t.campaignName}</a></>}</div>
                {t.status === 'Needs revisions' && t.revisionNote && <div className="rev-note">Revisions: {t.revisionNote.length > 140 ? `${t.revisionNote.slice(0, 140)}…` : t.revisionNote}</div>}</> },
              { label: 'Assigned to', render: t => t.assignees.length
                ? <div className="tags">{t.assignees.map(a => <Pill key={a.id} cls={a.id === me.id ? 'info' : undefined}>{a.id === me.id ? `${a.name} (you)` : a.name}</Pill>)}</div>
                : <span className="muted">Not assigned</span> },
              { label: 'Due or publish', render: t => <span style={t.dueDate && t.dueDate < today && !DONE_TASK_STATUSES.includes(t.status) ? { color: 'var(--bad)' } : undefined}>{fmtDate(t.dueDate)}</span> },
              { label: 'Priority', render: t => <Status s={t.priority} /> },
              { label: 'Status', render: t => <><Status s={t.status} />{t.approvedByName && ADMIN_TASK_STATUSES.includes(t.status) && <div className="muted" title={fmtDateTime(t.approvedAt)}>by {t.approvedByName}</div>}</> },
              { label: 'Links', render: t => <div className="stack">{t.creativeLink && <Ext href={t.creativeLink}>Creative</Ext>}{t.publishedLink && <Ext href={t.publishedLink}>Published</Ext>}{!t.creativeLink && !t.publishedLink && <span className="muted">—</span>}</div> },
              { label: '', render: t => <div className="acts-cell">
                {['Planned', 'In progress'].includes(t.status) && <button className="btn sm" onClick={() => quick(t, 'Ready for review', 'Sent for review.')}>Send for review</button>}
                {t.status === 'Needs revisions' && <button className="btn sm" onClick={() => setFeedback(t)}>Revise and resend</button>}
                {admin && t.status === 'Ready for review' && <button className="btn sm" onClick={() => setFeedback(t)}>Send back</button>}
                {admin && t.status === 'Ready for review' && <button className="btn sm primary" onClick={() => quick(t, 'Approved', 'Approved.')}>Approve</button>}
                <button className="btn sm ghost" onClick={() => setFeedback(t)}>Feedback{t.feedbackCount ? ` (${t.feedbackCount})` : ''}</button>
                {!locked(t) && <button className="btn sm" onClick={() => setEditing(t)}>Edit</button>}
              </div> },
            ]} />
        );
      }}</Loaded>
      {feedback && <FeedbackDialog task={feedback} onClose={() => setFeedback(null)} onChanged={() => list.reload()} />}
      {editing && <FormModal title={editing === 'new' ? 'Add team work' : 'Edit team work'} onClose={() => setEditing(null)}
        initial={editing === 'new' ? { status: 'Planned', priority: 'Normal', assigneeIds: [me.id] } : editing}
        note={<>{admin ? null : 'Only an administrator can approve or publish work. '}{editing !== 'new' && <DeleteRecord type="task" id={editing.id} onDone={() => { setEditing(null); list.reload(); }} />}</>}
        fields={[
          { k: 'title', l: 'Title', req: true, full: true }, { k: 'brand', l: 'Brand', t: 'select', o: BRANDS }, { k: 'workType', l: 'Work type', t: 'select', o: WORK_TYPES },
          { k: 'dueDate', l: 'Due or publication date', t: 'date' },
          { k: 'priority', l: 'Priority', t: 'select', blank: false, o: PRIORITIES }, { k: 'status', l: 'Status', t: 'select', blank: false, o: statusOpts(editing === 'new' ? undefined : editing.status) },
          { k: 'assigneeIds', l: 'Assigned to', t: 'multi', o: assignable(editing === 'new' ? [] : editing.assignees),
            help: 'Tick everyone working on this. Each person sees it under Mine and gets the due-date alerts.' },
          ...(hasDiv(me, 'marketing') ? [{ k: 'campaignId', l: 'Campaign', t: 'select' as const, o: (campaigns.data?.campaigns ?? []).map(c => [c.id, c.name] as [string, string]) }] : []),
          { k: 'brief', l: 'Brief', t: 'textarea', rows: 4 }, { k: 'creativeLink', l: 'Creative link', t: 'url' }, { k: 'publishedLink', l: 'Published link', t: 'url', help: 'Required to mark work Published.' },
        ]}
        onSubmit={async v => {
          const payload = { title: v.title, brand: v.brand ?? '', workType: v.workType ?? '', assigneeIds: v.assigneeIds ?? [], dueDate: v.dueDate ?? '', priority: v.priority, brief: v.brief ?? '', creativeLink: v.creativeLink ?? '', publishedLink: v.publishedLink ?? '', status: v.status, campaignId: v.campaignId || null };
          if (editing === 'new') await api.post('/api/tasks', payload); else await api.patch(`/api/tasks/${editing.id}`, { ...payload, rev: editing.rev });
          toast('Work saved.'); list.reload();
        }} />}
    </>
  );
}

type Feedback = { id: string; kind: 'comment' | 'revisions' | 'status'; body: string; createdAt: string; memberId: string; memberName: string | null };
const MOVED: Record<string, string> = { 'Ready for review': 'sent this for review', Approved: 'approved this', Published: 'marked this published', Completed: 'marked this completed', 'Needs revisions': 'sent this back for revisions' };

/**
 * The feedback thread on a work item. Anyone can add feedback. Administrators can send work back for revisions
 * (with a note saying what to change) or approve it; the people assigned revise it and send it for review again.
 */
function FeedbackDialog({ task, onClose, onChanged }: { task: Task; onClose: () => void; onChanged: () => void }) {
  const { me } = useSession();
  const toast = useToast();
  const admin = isAdmin(me);
  const [items, setItems] = useState<Feedback[] | null>(null);
  const [text, setText] = useState(''), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const load = () => api.get<{ feedback: Feedback[] }>(`/api/tasks/${task.id}/feedback`).then(d => setItems(d.feedback), e => setErr((e as Error).message));
  useEffect(() => { load(); }, [task.id]);
  const assigned = task.assigneeIds.includes(me.id);
  const done = DONE_TASK_STATUSES.includes(task.status);
  const canSendBack = admin && !done && task.status !== 'Needs revisions';
  const canResend = task.status === 'Needs revisions' && (assigned || admin);
  const lastAsk = [...(items ?? [])].reverse().find(f => f.kind === 'revisions');

  const run = async (what: () => Promise<unknown>, msg: string, close: boolean) => {
    setBusy(true); setErr('');
    try { await what(); toast(msg); setText(''); onChanged(); if (close) onClose(); else await load(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const note = text.trim();
  const comment = () => run(() => api.post(`/api/tasks/${task.id}/feedback`, { body: note }), 'Feedback added.', false);
  const sendBack = () => {
    if (!note) { setErr('Write what needs to change before sending it back.'); return; }
    run(() => api.post(`/api/tasks/${task.id}/revisions`, { body: note, rev: task.rev }), 'Sent back for revisions.', true);
  };
  const moveTo = (status: string, msg: string) => run(async () => {
    if (note) await api.post(`/api/tasks/${task.id}/feedback`, { body: note });
    await api.patch(`/api/tasks/${task.id}`, { ...payloadOf(task), status, rev: task.rev });
  }, msg, true);

  return (
    <Modal title={`Feedback: ${task.title}`} onClose={onClose} footer={<>
      <button type="button" className="btn ghost" onClick={onClose}>Close</button>
      <button type="button" className="btn" disabled={busy || !note} onClick={comment}>Add feedback</button>
      {canSendBack && <button type="button" className="btn" disabled={busy} onClick={sendBack}>Send back for revisions</button>}
      {admin && task.status === 'Ready for review' && <button type="button" className="btn primary" disabled={busy} onClick={() => moveTo('Approved', 'Approved.')}>Approve</button>}
      {canResend && <button type="button" className="btn primary" disabled={busy} onClick={() => moveTo('Ready for review', 'Sent for review again.')}>Send for review again</button>}
    </>}>
      <p className="muted" style={{ marginTop: 0 }}><Status s={task.status} /> {task.assignees.length ? `Assigned to ${task.assignees.map(a => a.name).join(', ')}` : 'Not assigned'}</p>
      {task.status === 'Needs revisions' && lastAsk && <div className="fb-ask"><strong>Revisions requested by {lastAsk.memberName ?? 'an administrator'}</strong><div className="fb-body">{lastAsk.body}</div></div>}
      {items === null ? <p className="muted">Loading…</p> : items.length === 0 ? <p className="muted">No feedback yet.</p> : (
        <ul className="fb-list">{items.map(f => f.kind === 'status'
          ? <li key={f.id} className="fb-item status">{f.memberName ?? 'Someone'} {MOVED[f.body] ?? `moved this to ${f.body}`} · {fmtDateTime(f.createdAt)}</li>
          : <li key={f.id} className={`fb-item ${f.kind}`}>
              <div className="fb-who"><strong>{f.memberName ?? 'Someone'}</strong>{f.kind === 'revisions' && ' asked for revisions'} · {fmtDateTime(f.createdAt)}</div>
              <div className="fb-body">{f.body}</div>
            </li>)}</ul>
      )}
      <div className="field full">
        <label htmlFor="fb-text">{canResend ? 'What you changed (optional)' : canSendBack ? 'Your feedback' : 'Add feedback'}</label>
        <textarea id="fb-text" rows={4} maxLength={4000} value={text} onChange={e => setText(e.target.value)}
          placeholder={canSendBack ? 'Say what needs to change. Send back for revisions returns it to the people assigned.' : 'Write feedback for the team.'} />
      </div>
      {err && <p className="err" role="alert">{err}</p>}
    </Modal>
  );
}
