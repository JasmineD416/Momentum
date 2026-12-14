import { useState } from 'react';
import { BRANDS, TRACKER_STATUSES } from '../../shared/constants';
import { api } from '../api';
import { businessToday, fmtDate, fmtDateTime } from '../format';
import { useSession } from '../session';
import { Confirm, DataTable, FormModal, Loaded, PageHead, Status, useLoad, useToast } from '../ui';
import { DeleteRecord } from '../DeleteRecord';

type Person = { id: string; name: string; codeName: string; title: string; role: string; active: number; inProgress: number; notStarted: number; overdue: number; doneWeek: number; lastUpdate: string | null };
type Task = { id: string; number: number | null; memberId: string; taskDate: string; brand: string; title: string; status: string; dueDate: string; notes: string; addedBy: string | null; addedByName: string | null;
  completedAt: string | null; updatedAt: string; rev: number; canChange: boolean };

const VIEWS = ['Open', 'Completed', 'All'] as const;
const payloadOf = (t: Task) => ({ taskDate: t.taskDate, brand: t.brand, title: t.title, status: t.status, dueDate: t.dueDate, notes: t.notes });

/**
 * Team › Task trackers. Replaces the per-person sheets of the JDCo task tracker spreadsheet. Everyone's tracker is
 * visible to the team so people can see what's being worked on, add tasks for a teammate and help where needed.
 * The Owner's tracker is private to the Owner.
 */
export function TaskTrackers() {
  const { me } = useSession();
  const toast = useToast();
  const people = useLoad(() => api.get<{ people: Person[] }>('/api/trackers'), []);
  const [who, setWho] = useState<string>(me.id);
  const [view, setView] = useState<(typeof VIEWS)[number]>('Open');
  const tasks = useLoad(() => api.get<{ tasks: Task[] }>(`/api/trackers/${who}`), [who]);
  const [editing, setEditing] = useState<Task | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Task | null>(null);
  const today = businessToday();
  const reload = () => { tasks.reload(); people.reload(); };
  const run = async (what: () => Promise<unknown>, msg: string) => { try { await what(); toast(msg); reload(); } catch (e) { toast((e as Error).message); } };
  const setStatus = (t: Task, status: string) => run(() => api.patch(`/api/trackers/task/${t.id}`, { ...payloadOf(t), status, rev: t.rev }), status === 'Completed' ? 'Marked completed.' : `Moved to ${status}.`);

  const list = people.data?.people ?? [];
  const current = list.find(p => p.id === who);
  const mine = who === me.id;
  const privateNote = me.role === 'Owner' && mine ? 'Your tracker is private: only you can see it.' : '';
  const label = (p: Person) => (p.id === me.id ? `${p.name} (you)` : p.name);

  return (
    <>
      <PageHead title="Task trackers" sub="Everyone’s task list in one place, so the team can see what’s being worked on, assign tasks and help where needed. Keep client-specific notes in the JD Law file, not here."
        actions={<button className="btn primary" onClick={() => setEditing('new')} disabled={!current}>{mine ? 'Add task' : `Add task for ${current?.name ?? ''}`}</button>} />

      <Loaded state={people}>{d => (
        <div className="tiles">{d.people.map(p => (
          <button key={p.id} type="button" className={`tile tracker-tile${p.id === who ? ' on' : ''}`} onClick={() => setWho(p.id)} aria-pressed={p.id === who}>
            <div className="k">{label(p)}{p.role === 'Owner' && p.id === me.id ? ' · private' : ''}{!p.active ? ' · access off' : ''}</div>
            <div className="v small">{p.inProgress} in progress · {p.notStarted} not started</div>
            <div className="muted" style={{ fontSize: 12 }}>
              {p.overdue > 0 && <span style={{ color: 'var(--bad)' }}>{p.overdue} overdue · </span>}
              {p.doneWeek} completed this week{p.lastUpdate ? ` · updated ${fmtDate(p.lastUpdate.slice(0, 10))}` : ''}
            </div>
          </button>
        ))}</div>
      )}</Loaded>

      {current && <h2 style={{ fontSize: 17, margin: '4px 0 8px' }}>{mine ? 'My tracker' : `${current.name}’s tracker`}{current.title && <span className="muted" style={{ fontWeight: 400 }}> · {current.title}</span>}</h2>}
      {privateNote && <p className="muted" style={{ marginTop: 0 }}>{privateNote}</p>}
      <div className="tabs">{VIEWS.map(v => <button key={v} className={v === view ? 'on' : ''} onClick={() => setView(v)}>{v}</button>)}</div>
      <Loaded state={tasks}>{d => {
        const rows = d.tasks.filter(t => view === 'All' || (view === 'Completed' ? t.status === 'Completed' : t.status !== 'Completed'));
        return (
          <DataTable rows={rows} rowKey={t => t.id} no={t => t.number} empty={view === 'Completed' ? 'Nothing completed yet.' : 'No open tasks.'}
            search={{ placeholder: 'Search tasks', text: t => [t.title, t.brand, t.notes, t.status, t.addedByName ?? ''].join(' ') }}
            columns={[
              { label: 'Date', render: t => fmtDate(t.taskDate) },
              { label: 'Brand', render: t => t.brand || <span className="muted">—</span> },
              { label: 'Task', render: t => <><strong>{t.title}</strong>
                {t.addedBy && t.addedBy !== t.memberId && <div className="muted">Added by {t.addedBy === me.id ? 'you' : t.addedByName ?? 'a teammate'}</div>}</> },
              { label: 'Status', render: t => <><Status s={t.status} />{t.completedAt && <div className="muted" title={fmtDateTime(t.completedAt)}>{fmtDate(t.completedAt.slice(0, 10))}</div>}</> },
              { label: 'Due', render: t => <span style={t.dueDate && t.dueDate < today && t.status !== 'Completed' ? { color: 'var(--bad)' } : undefined}>{fmtDate(t.dueDate)}</span> },
              { label: 'Notes', render: t => t.notes ? <span className="pre-wrap">{t.notes.length > 200 ? `${t.notes.slice(0, 200)}…` : t.notes}</span> : <span className="muted">—</span> },
              { label: '', render: t => t.canChange ? <div className="acts-cell">
                {t.status === 'Not started' && <button className="btn sm" onClick={() => setStatus(t, 'In progress')}>Start</button>}
                {t.status !== 'Completed' && <button className="btn sm primary" onClick={() => setStatus(t, 'Completed')}>Complete</button>}
                <button className="btn sm" onClick={() => setEditing(t)}>Edit</button>
                <button className="btn sm ghost" onClick={() => setDeleting(t)}>Delete</button>
              </div> : null },
            ]} />
        );
      }}</Loaded>

      {editing && current && <FormModal title={editing === 'new' ? (mine ? 'Add task' : `Add task for ${current.name}`) : 'Edit task'} onClose={() => setEditing(null)}
        initial={editing === 'new' ? { taskDate: today, status: 'Not started' }
          : editing.brand && !(BRANDS as readonly string[]).includes(editing.brand) ? { ...editing, brand: 'Other', brandOther: editing.brand } : editing}
        note={editing === 'new' ? (mine ? undefined : `This goes on ${current.name}’s tracker and they’ll see it in their Attention centre.`) : <DeleteRecord type="personal-task" id={editing.id} onDone={() => { setEditing(null); reload(); }} />}
        fields={[
          { k: 'title', l: 'Task / activity', req: true, full: true },
          { k: 'taskDate', l: 'Date', t: 'date', req: true }, { k: 'brand', l: 'Brand', t: 'select', o: [...BRANDS, 'Other'] },
          { k: 'brandOther', l: 'Other: which brand or project?', when: v => v.brand === 'Other' },
          { k: 'status', l: 'Status', t: 'select', blank: false, o: TRACKER_STATUSES }, { k: 'dueDate', l: 'Due date', t: 'date', help: 'Optional. A due date brings it to their Attention centre.' },
          { k: 'notes', l: 'Notes', t: 'textarea', rows: 4, full: true },
        ]}
        onSubmit={async v => {
          const brand = v.brand === 'Other' ? String(v.brandOther ?? '').trim() || 'Other' : v.brand ?? '';
          const payload = { taskDate: v.taskDate, brand, title: v.title, status: v.status, dueDate: v.dueDate ?? '', notes: v.notes ?? '' };
          if (editing === 'new') await api.post(`/api/trackers/${current.id}`, payload); else await api.patch(`/api/trackers/task/${editing.id}`, { ...payload, rev: editing.rev });
          toast('Task saved.'); reload();
        }} />}
      {deleting && <Confirm title="Delete this task?" label="Delete" onClose={() => setDeleting(null)}
        text={<>This removes <strong>{deleting.title}</strong> from the tracker. It can’t be undone.</>}
        onConfirm={() => run(() => api.post(`/api/trackers/task/${deleting.id}/delete`), 'Task deleted.')} />}
    </>
  );
}
