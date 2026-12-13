import { useMemo, useState, type ReactNode } from 'react';
import { CURRENCIES, utmUrl } from '../../shared/constants';
import {
  APPROVAL_KINDS, CAMPAIGN_STAGES, CAMPAIGN_TYPES, DONE_DELIVERABLE_STAGES, MC_PRIORITIES, PRODUCTION_STAGES, RECURRENCES, SENSITIVE_FLAGS, TASK_STATES, type McRole,
} from '../../shared/mcc';
import { api } from '../api';
import { businessToday, fmtDate, fmtDateTime, money } from '../format';
import { DeleteRecord } from '../DeleteRecord';
import { go, href } from '../router';
import { isOwner, useSession } from '../session';
import { DataTable, DefList, Empty, FormModal, Loaded, Modal, PageHead, Pill, useLoad, useToast, type Field, type Values } from '../ui';
import { CampaignResults } from './Campaigns';
import { ObjectivesPanel } from './Analytics';
import { SpecialistPanel, hasSpecialist } from './Reporting';

/* Marketing Command Centre, Phase 2: My Work, Campaign Manager, content production, the content calendar, the Approval Centre and settings. */

type J = Record<string, any>;
export type McMe = { id: string; role: McRole; scope: string[]; canEditBrands: boolean; people: { id: string; name: string }[] };
export type BrandLite = { id: string; parentId: string | null; name: string; path: string; status: string; category: string; practiceAreas: string[] };

export const useMe = () => useLoad(() => api.get<McMe>('/api/mcc/me'), []);
export const useBrands = () => useLoad(() => api.get<{ brands: BrandLite[] }>('/api/mcc/brands'), []);
export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
export const people = (me?: McMe) => (me?.people ?? []).map(p => [p.id, p.name] as [string, string]);
const crumb = <a href={href('campaigns')}>Campaign manager</a>;
export const isEditor = (me?: McMe) => me?.role === 'Executive' || me?.role === 'Manager';

/** Brands in tree order, labelled by their full path. */
export function brandOptions(brands: BrandLite[], filter: (b: BrandLite) => boolean = b => b.status !== 'Archived'): [string, string][] {
  const kids = new Map<string | null, BrandLite[]>();
  for (const b of brands) kids.set(b.parentId, [...(kids.get(b.parentId) ?? []), b]);
  const out: [string, string][] = [];
  const walk = (p: string | null) => { for (const b of kids.get(p) ?? []) { if (filter(b)) out.push([b.id, b.path]); walk(b.id); } };
  walk(null);
  return out;
}

const STAGE_CLS: Record<string, string> = {
  Red: 'bad', Amber: 'warn', Green: 'ok', Grey: '', Submitted: 'info', Returned: 'warn',
  Draft: '', Proposed: 'info', Approved: 'info', 'In progress': 'ok', Blocked: 'bad', Completed: 'ok', Cancelled: '', Archived: '',
  Backlog: '', Ready: 'info', Review: 'info', 'Changes requested': 'warn', Done: 'ok',
  Brief: '', 'Draft copy': '', Creative: '', 'Internal review': 'info', 'Compliance review': 'info', 'Final approval': 'info', 'Ready to schedule': 'info', Scheduled: 'pink',
  'Published – unverified': 'warn', 'Published – verified': 'ok', 'Performance reviewed': 'ok', Failed: 'bad',
  Pending: 'info', Rejected: 'bad', Superseded: '', Withdrawn: '',
};
export const Stage = ({ s }: { s: string }) => <Pill cls={STAGE_CLS[s] ?? ''}>{s}</Pill>;

export function HistoryList({ items }: { items: J[] }) {
  if (!items.length) return <Empty>No changes recorded yet.</Empty>;
  return <ul className="mc-log">{items.map(h => <li key={h.id}><b>{h.action}</b> <span className="muted">· {h.actorName ?? 'System'} · {fmtDateTime(h.at)}</span></li>)}</ul>;
}

/* ---------------- Tasks (shared by My Work and campaign pages) ---------------- */

function TaskForm({ me, task, campaignId, brandId, siblings, onClose, onDone }: { me: McMe; task?: J; campaignId?: string; brandId?: string; siblings: J[]; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const brands = useBrands();
  if (!brands.data) return null;
  const fields: Field[] = [
    { k: 'title', l: 'Task', req: true, full: true },
    { k: 'assigneeId', l: 'Assigned to', t: 'select', o: people(me), blank: 'Not assigned' },
    { k: 'reviewerId', l: 'Reviewer', t: 'select', o: people(me), blank: 'No reviewer', help: 'If set, the reviewer marks it done.' },
    { k: 'priority', l: 'Priority', t: 'select', o: MC_PRIORITIES, blank: false },
    { k: 'dueDate', l: 'Due date', t: 'date' },
    { k: 'effortHours', l: 'Estimated hours', t: 'number' },
    { k: 'recurrence', l: 'Repeats', t: 'select', o: RECURRENCES.filter(Boolean), blank: 'Doesn’t repeat', help: 'The next occurrence is made when this one is done or cancelled.' },
    ...(!campaignId && !task?.campaignId ? [{ k: 'brandId', l: 'Brand', t: 'select', o: brandOptions(brands.data.brands), blank: 'None' } as Field] : []),
    { k: 'dependsOn', l: 'Waits on (must be done first)', t: 'multi', o: siblings.filter(s => s.id !== task?.id && s.state !== 'Cancelled').map(s => [s.id, s.title] as [string, string]), when: () => siblings.length > 0 },
    { k: 'criteria', l: 'Done when', t: 'textarea', rows: 2 },
    { k: 'required', l: 'Required', t: 'check', cl: 'Counts toward the campaign’s progress and must be finished (or cancelled) before closing' },
    { k: 'notes', l: 'Notes', t: 'textarea', rows: 2 },
  ];
  const initial = task ? { ...task, dependsOn: (task.dependsOn ?? []).map((d: J) => d.id), effortHours: task.effortHours ?? '' } : { priority: 'Normal', required: true, brandId: brandId ?? '', dependsOn: [] };
  return (
    <FormModal title={task ? 'Edit task' : 'Add a task'} fields={fields} initial={initial} onClose={onClose}
      note={task ? <DeleteRecord type="mc-task" id={task.id} onDone={() => { onClose(); onDone(); }} /> : undefined} onSubmit={async v => {
      const payload = {
        title: v.title, campaignId: task?.campaignId ?? campaignId ?? null, deliverableId: task?.deliverableId ?? null, brandId: v.brandId || task?.brandId || null,
        assigneeId: v.assigneeId || null, reviewerId: v.reviewerId || null, priority: v.priority, dueDate: v.dueDate ?? '', effortHours: v.effortHours === '' || v.effortHours == null ? null : Number(v.effortHours),
        required: !!v.required, criteria: v.criteria ?? '', dependsOn: v.dependsOn ?? [], recurrence: v.recurrence ?? '', notes: v.notes ?? '',
      };
      if (task) await api.put(`/api/mcc/tasks/${task.id}`, { ...payload, rev: task.rev }); else await api.post('/api/mcc/tasks', payload);
      toast('Task saved.'); onDone();
    }} />
  );
}

const NEXT: Record<string, [string, string][]> = {
  Backlog: [['Ready', 'Mark ready'], ['Cancelled', 'Cancel']],
  Ready: [['In progress', 'Start'], ['Blocked', 'Blocked'], ['Cancelled', 'Cancel']],
  'In progress': [['Review', 'Send for review'], ['Done', 'Done'], ['Blocked', 'Blocked'], ['Cancelled', 'Cancel']],
  Blocked: [['In progress', 'Unblock'], ['Cancelled', 'Cancel']],
  Review: [['Done', 'Approve as done'], ['Changes requested', 'Request changes']],
  'Changes requested': [['In progress', 'Resume'], ['Review', 'Send for review']],
  Done: [['In progress', 'Reopen']], Cancelled: [['Backlog', 'Reopen']],
};

function TaskState({ me, task, to, onClose, onDone }: { me: McMe; task: J; to: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const reopen = task.state === 'Done' || task.state === 'Cancelled';
  const needsOverride = task.waiting && ['Ready', 'In progress', 'Review'].includes(to);
  const fields: Field[] = [
    ...(to === 'Blocked' ? [{ k: 'reason', l: 'What is blocking it', t: 'textarea', req: true, rows: 2 }, { k: 'blockerOwnerId', l: 'Who owns the blocker', t: 'select', req: true, o: people(me) },
      { k: 'reviewDate', l: 'Look at it again on', t: 'date', req: true }] as Field[] : []),
    ...(to === 'Done' || to === 'Review' ? [{ k: 'evidence', l: 'Evidence', t: 'textarea', rows: 2, help: 'A link or note showing it is done (for example the published link or document).' } as Field] : []),
    ...(to === 'Done' && isEditor(me) ? [{ k: 'waive', l: 'Waive evidence', t: 'check', cl: 'Done without evidence (recorded as a waiver)' } as Field] : []),
    ...(to === 'Changes requested' ? [{ k: 'reason', l: 'What needs to change', t: 'textarea', req: true, rows: 3 } as Field] : []),
    ...(to === 'Cancelled' || reopen ? [{ k: 'reason', l: reopen ? 'Why reopen it' : 'Why cancel it', t: 'textarea', req: true, rows: 2 } as Field] : []),
    ...(needsOverride ? [{ k: 'override', l: 'Start before its dependencies are done because…', t: 'textarea', req: true, rows: 2, help: `Waiting on: ${task.dependsOn.filter((d: J) => d.state !== 'Done' && d.state !== 'Cancelled').map((d: J) => d.title).join(', ')}. Managers only.` } as Field] : []),
  ];
  const submit = async (v: Values) => {
    await api.post(`/api/mcc/tasks/${task.id}/state`, { to, reason: v.reason ?? '', evidence: v.evidence ?? '', waive: !!v.waive, blockerOwnerId: v.blockerOwnerId || null, reviewDate: v.reviewDate ?? '', override: v.override ?? '' });
    toast(`${task.title}: ${to.toLowerCase()}.`); onDone();
  };
  if (!fields.length) { submit({}).catch(e => toast(e.message)).finally(onClose); return null; }
  return <FormModal title={`${task.title} → ${to}`} fields={fields} initial={{ evidence: task.evidence ?? '' }} submitLabel={to} onClose={onClose} onSubmit={submit} />;
}

function TaskTable({ me, tasks, onChange, showCampaign = true, campaignId, brandId }: { me: McMe; tasks: J[]; onChange: () => void; showCampaign?: boolean; campaignId?: string; brandId?: string }) {
  const [move, setMove] = useState<{ task: J; to: string } | null>(null);
  const [edit, setEdit] = useState<J | null | 'new'>(null);
  const [hist, setHist] = useState<J | null>(null);
  return (
    <>
      <DataTable rows={tasks} rowKey={t => t.id} no={t => t.number} rowClass={t => (t.overdue ? 'overdue' : '')} empty="No tasks."
        columns={[
          { label: 'Task', render: t => <><button className="linkbtn" onClick={() => setHist(t)}><strong>{t.title}</strong></button>
            {t.waiting && <div className="muted" style={{ fontSize: 12 }}>Waiting on {t.dependsOn.filter((d: J) => d.state !== 'Done' && d.state !== 'Cancelled').map((d: J) => d.title).join(', ')}</div>}
            {t.state === 'Blocked' && <div style={{ fontSize: 12, color: 'var(--bad)' }}>Blocked: {t.blockedReason} · {t.blockerOwnerName} · review {fmtDate(t.blockedReviewDate)}</div>}
            {t.recurrence && <div className="muted" style={{ fontSize: 12 }}>Repeats {t.recurrence.toLowerCase()}</div>}</> },
          ...(showCampaign ? [{ label: 'Campaign / brand', render: (t: J) => t.campaignId ? <a href={href(`campaign/${t.campaignId}`)}>{t.campaignName}</a> : t.brandPath || <span className="muted">—</span> }] : []),
          { label: 'Assigned', render: t => t.assigneeName ?? <span className="muted">Not assigned</span> },
          { label: 'Due', render: t => <>{t.dueDate ? fmtDate(t.dueDate) : <span className="muted">—</span>}{t.overdue && <div style={{ fontSize: 12, color: 'var(--bad)' }}>Overdue</div>}</> },
          { label: 'Priority', render: t => t.priority === 'Normal' ? <span className="muted">Normal</span> : <Pill cls={t.priority === 'Critical' ? 'bad' : t.priority === 'High' ? 'warn' : ''}>{t.priority}</Pill> },
          { label: 'Hours', num: true, render: t => t.effortHours ?? <span className="muted">—</span> },
          { label: 'State', render: t => <><Stage s={t.state} />{!t.required && <div className="muted" style={{ fontSize: 12 }}>Optional</div>}</> },
          { label: '', render: t => t.canAct ? <div className="mc-acts">{(NEXT[t.state] ?? []).map(([to, l]) => <button key={to} className="btn sm ghost" onClick={() => setMove({ task: t, to })}>{l}</button>)}
            <button className="btn sm ghost" onClick={() => setEdit(t)}>Edit</button></div> : null },
        ]} />
      {(campaignId || brandId !== undefined) && <p><button className="btn sm" onClick={() => setEdit('new')}>Add a task</button></p>}
      {move && <TaskState me={me} task={move.task} to={move.to} onClose={() => setMove(null)} onDone={onChange} />}
      {edit && <TaskForm me={me} task={edit === 'new' ? undefined : edit} campaignId={campaignId} brandId={brandId} siblings={tasks} onClose={() => setEdit(null)} onDone={onChange} />}
      {hist && <TaskHistory id={hist.id} onClose={() => setHist(null)} />}
    </>
  );
}

function TaskHistory({ id, onClose }: { id: string; onClose: () => void }) {
  const d = useLoad(() => api.get<{ task: J; history: J[] }>(`/api/mcc/tasks/${id}`), [id]);
  return (
    <Modal title="Task" onClose={onClose}>
      <Loaded state={d}>{({ task: t, history }) => (
        <>
          <DefList items={[['Task', t.title], ['State', <Stage s={t.state} />], ['Assigned', t.assigneeName], ['Reviewer', t.reviewerName], ['Due', t.dueDate && fmtDate(t.dueDate)],
            ['Done when', t.criteria], ['Evidence', t.evidence ? <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{t.evidence}</span> : t.evidenceWaivedBy ? 'Waived' : ''],
            ['Waits on', t.dependsOn.map((x: J) => `${x.title} (${x.state})`).join(', ')], ['Override', t.overrideReason], ['Cancelled because', t.cancelReason], ['Notes', t.notes]]} />
          <h3>History</h3><HistoryList items={history} />
        </>
      )}</Loaded>
    </Modal>
  );
}

/* ---------------- My Work ---------------- */

export function MyWork() {
  const me = useMe();
  const d = useLoad(() => api.get<J>('/api/mcc/my-work'), []);
  const toast = useToast();
  return (
    <>
      <PageHead title="My work" crumb="Marketing Command Centre" sub="Your marketing tasks, deliverables and reviews. Update the state and attach evidence before the end of the day." />
      <Loaded state={d}>{x => {
        const overdue = x.tasks.filter((t: J) => t.overdue).length, blocked = x.tasks.filter((t: J) => t.state === 'Blocked').length;
        return (
          <>
            <div className="tiles">
              <div className="tile"><div className="k">Open tasks</div><div className="v">{x.tasks.length}</div></div>
              <div className="tile"><div className="k">Overdue</div><div className="v" style={overdue ? { color: 'var(--bad)' } : undefined}>{overdue}</div></div>
              <div className="tile"><div className="k">Blocked</div><div className="v">{blocked}</div></div>
              <div className="tile"><div className="k">Estimated hours remaining</div><div className="v">{x.effortHours || '—'}</div></div>
              <a className="tile" href={href('approvals')}><div className="k">Approvals waiting for you</div><div className="v">{x.approvals}</div></a>
            </div>
            <section className="card"><h3>Tasks</h3>{me.data && <TaskTable me={me.data} tasks={x.tasks} onChange={d.reload} brandId="" />}</section>
            <section className="card"><h3>Deliverables you own</h3>
              <DataTable rows={x.deliverables} rowKey={(r: J) => r.id} no={(r: J) => r.number} empty="No open deliverables." columns={[
                { label: 'Content', render: (r: J) => <a href={href(`mc-content/${r.contentId}`)}>{r.title}</a> }, { label: 'Channel', render: (r: J) => r.platform },
                { label: 'Brand', render: (r: J) => r.brandPath }, { label: 'Due', render: (r: J) => r.dueDate ? fmtDate(r.dueDate) : '—' },
                { label: 'Scheduled', render: (r: J) => r.scheduledAt ? r.scheduledAt.replace('T', ' ') : '—' }, { label: 'Stage', render: (r: J) => <Stage s={r.stage} /> },
              ]} />
            </section>
            <section className="card"><h3>Recent notices {x.notices.some((n: J) => !n.readAt) && <button className="btn sm ghost" style={{ float: 'right' }} onClick={() => api.post('/api/mcc/notices/read').then(d.reload).catch(e => toast(e.message))}>Mark all read</button>}</h3>
              {!x.notices.length ? <Empty>No notices.</Empty> : <ul className="mc-log">{x.notices.map((n: J) => (
                <li key={n.id} style={n.readAt ? { opacity: .65 } : undefined}><b>{n.kind}</b>: <a href={href(n.link)}>{n.title}</a> {n.detail && <span className="muted">· {n.detail}</span>} <span className="muted">· {fmtDateTime(n.createdAt)}</span></li>
              ))}</ul>}
            </section>
          </>
        );
      }}</Loaded>
    </>
  );
}

/* ---------------- Campaign Manager ---------------- */

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-');

function CampaignForm({ me, brands, campaign, onClose, onDone }: { me: McMe; brands: BrandLite[]; campaign?: J; onClose: () => void; onDone: (id?: string) => void }) {
  const toast = useToast();
  const inScope = (b: BrandLite) => b.status !== 'Archived' && (isEditor(me) || me.scope.includes(b.id));
  const jurisdictions = brands.filter(b => b.category === 'Jurisdiction');
  const areas = [...new Set(jurisdictions.flatMap(b => b.practiceAreas))];
  const fields: Field[] = [
    { k: 'name', l: 'Campaign name', req: true, full: true },
    { k: 'brandIds', l: 'Brands', t: 'multi', req: true, o: brandOptions(brands, inScope), help: 'One record for all of them: brand pages show it, portfolio totals count it once.' },
    { k: 'primaryBrandId', l: 'Primary brand', t: 'select', o: brandOptions(brands, inScope), blank: 'The first one chosen' },
    { k: 'ownerId', l: 'Owner', t: 'select', req: true, o: people(me), blank: false }, { k: 'supervisorId', l: 'Supervisor', t: 'select', o: people(me), blank: 'None' },
    { k: 'campaignType', l: 'Type', t: 'select', o: CAMPAIGN_TYPES }, { k: 'priority', l: 'Priority', t: 'select', o: MC_PRIORITIES, blank: false },
    { k: 'startDate', l: 'Start date', t: 'date' }, { k: 'endDate', l: 'End date', t: 'date' },
    { k: 'objective', l: 'Objective', t: 'textarea', rows: 2 }, { k: 'audience', l: 'Audience' }, { k: 'market', l: 'Market' },
    { k: 'practiceArea', l: 'Practice area (legal campaigns)', t: 'select', o: areas, blank: 'Not a legal campaign', help: 'Must be authorized for every jurisdiction chosen.' },
    { k: 'sensitive', l: 'Needs designated approval', t: 'multi', o: SENSITIVE_FLAGS, help: 'Anything ticked goes to the executive and needs a compliance review before content is scheduled.' },
    { k: 'h1', l: 'Measurement', t: 'h' },
    { k: 'metric', l: 'Target metric', help: 'What is counted and where it comes from, e.g. “Qualified inquiries (intake records)”.' }, { k: 'baseline', l: 'Baseline', help: 'Write “not measured yet” rather than guessing.' },
    { k: 'target', l: 'Target', help: 'Targets need the owner’s approval.' }, { k: 'expectedDeliverables', l: 'Expected deliverables', t: 'textarea', rows: 2 },
    { k: 'h2', l: 'Budget', t: 'h' },
    { k: 'currency', l: 'Currency', t: 'select', o: CURRENCIES, blank: false }, { k: 'budgetCents', l: 'Budget including tax', t: 'money' },
    { k: 'h3', l: 'Link builder', t: 'h' },
    { k: 'landingUrl', l: 'Landing page', t: 'url', full: true }, { k: 'utmSource', l: 'Source (utm_source)' }, { k: 'utmMedium', l: 'Medium (utm_medium)' },
    { k: 'utmCampaign', l: 'Campaign (utm_campaign)', help: 'Leave blank to use the campaign name.' }, { k: 'utmContent', l: 'Content (utm_content)' }, { k: 'utmTerm', l: 'Term (utm_term)' },
    { k: 'notes', l: 'Notes', t: 'textarea', rows: 2 },
  ];
  const initial = campaign ? { ...campaign, brandIds: campaign.brands.map((b: J) => b.id), primaryBrandId: campaign.brands.find((b: J) => b.isPrimary)?.id ?? '' }
    : { ownerId: me.id, priority: 'Normal', currency: 'CAD', brandIds: [], sensitive: [] };
  return (
    <FormModal title={campaign ? `Edit ${campaign.name}` : 'New campaign'} fields={fields} initial={initial} onClose={onClose}
      intro={!campaign ? <p className="muted" style={{ marginTop: 0 }}>A campaign starts as a draft. Propose it when the objective, audience, dates, metric, baseline, target and expected deliverables are filled in.</p> : undefined}
      live={v => v.landingUrl ? <div className="infobox" style={{ wordBreak: 'break-all' }}><strong>Tracked link:</strong> {utmUrl(v.landingUrl, { source: v.utmSource, medium: v.utmMedium, campaign: v.utmCampaign || slug(v.name ?? ''), content: v.utmContent, term: v.utmTerm }) || 'Enter a full https:// address.'}</div> : null}
      onSubmit={async v => {
        const payload = {
          name: v.name, brandIds: v.brandIds, primaryBrandId: v.primaryBrandId || null, ownerId: v.ownerId, supervisorId: v.supervisorId || null, campaignType: v.campaignType ?? '',
          objective: v.objective ?? '', audience: v.audience ?? '', market: v.market ?? '', practiceArea: v.practiceArea ?? '', priority: v.priority, startDate: v.startDate ?? '', endDate: v.endDate ?? '',
          currency: v.currency, budgetCents: v.budgetCents ?? 0, metric: v.metric ?? '', baseline: v.baseline ?? '', target: v.target ?? '', expectedDeliverables: v.expectedDeliverables ?? '',
          sensitive: v.sensitive ?? [], landingUrl: v.landingUrl ?? '', utmSource: v.utmSource ?? '', utmMedium: v.utmMedium ?? '', utmCampaign: v.utmCampaign || (v.landingUrl ? slug(v.name) : ''),
          utmContent: v.utmContent ?? '', utmTerm: v.utmTerm ?? '', notes: v.notes ?? '',
        };
        if (campaign) { await api.put(`/api/mcc/campaigns/${campaign.id}`, { ...payload, rev: campaign.rev }); toast('Campaign saved.'); onDone(); }
        else { const r = await api.post<{ id: string }>('/api/mcc/campaigns', payload); toast('Draft campaign created.'); onDone(r.id); }
      }} />
  );
}

const progressText = (p: { done: number; total: number }) => (p.total ? `${p.done} of ${p.total} required tasks` : 'No tasks yet');

export function CampaignManager() {
  const me = useMe(), brands = useBrands();
  const d = useLoad(() => api.get<{ campaigns: J[] }>('/api/mcc/campaigns'), []);
  const [view, setView] = useState<'table' | 'board' | 'timeline'>('table');
  const [stage, setStage] = useState('open'), [brand, setBrand] = useState(''), [owner, setOwner] = useState('');
  const [adding, setAdding] = useState(false);
  return (
    <>
      <PageHead title="Campaign manager" crumb="Marketing Command Centre" sub="Every campaign from draft to close. The executive approves launches, budgets and sensitive claims."
        actions={<button className="btn primary" onClick={() => setAdding(true)}>New campaign</button>} />
      <div className="toolbar">
        <div className="tabs" style={{ margin: 0 }}>{([['table', 'Table'], ['board', 'Board'], ['timeline', 'Timeline']] as const).map(([k, l]) => <button key={k} className={view === k ? 'on' : ''} onClick={() => setView(k)}>{l}</button>)}</div>
        <select aria-label="Stage" value={stage} onChange={e => setStage(e.target.value)}><option value="open">Open campaigns</option><option value="">All stages</option>{CAMPAIGN_STAGES.map(s => <option key={s}>{s}</option>)}</select>
        <select aria-label="Brand" value={brand} onChange={e => setBrand(e.target.value)}><option value="">All brands</option>{brandOptions(brands.data?.brands ?? [], () => true).map(([id, p]) => <option key={id} value={id}>{p}</option>)}</select>
        <select aria-label="Owner" value={owner} onChange={e => setOwner(e.target.value)}><option value="">Everyone</option>{people(me.data).map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select>
      </div>
      <Loaded state={d}>{({ campaigns }) => {
        const under = (id: string) => { const set = new Set([id]); let grew = true; while (grew) { grew = false; for (const b of brands.data?.brands ?? []) if (b.parentId && set.has(b.parentId) && !set.has(b.id)) { set.add(b.id); grew = true; } } return set; };
        const bset = brand ? under(brand) : null;
        const rows = campaigns.filter(ca => (stage === 'open' ? !['Completed', 'Cancelled', 'Archived'].includes(ca.stage) : !stage || ca.stage === stage)
          && (!bset || ca.brands.some((b: J) => bset.has(b.id))) && (!owner || ca.ownerId === owner));
        if (view === 'board') return <CampaignBoard rows={rows} />;
        if (view === 'timeline') return <CampaignTimeline rows={rows} />;
        return (
          <DataTable rows={rows} rowKey={c => c.id} no={c => c.number} empty={campaigns.length ? 'No campaigns match.' : 'No campaigns yet.'}
            search={{ placeholder: 'Search campaigns', text: c => [c.name, c.objective, c.ownerName, ...c.brands.map((b: J) => b.path)].join(' ') }}
            columns={[
              { label: 'Campaign', render: c => <><a href={href(`campaign/${c.id}`)}><strong>{c.name}</strong></a><div className="muted" style={{ fontSize: 12 }}>{c.brands.map((b: J) => b.path).join('; ')}</div></> },
              { label: 'Stage', render: c => <><Stage s={c.stage} />{c.pendingApproval && <div className="muted" style={{ fontSize: 12 }}>Waiting for approval</div>}</> },
              { label: 'Dates', render: c => c.startDate ? <>{fmtDate(c.startDate)}<div className="muted">to {fmtDate(c.endDate)}</div></> : <span className="muted">—</span> },
              { label: 'Owner', render: c => c.ownerName },
              { label: 'Progress', render: c => <>{progressText(c.progress)}{c.progress.overdue > 0 && <div style={{ fontSize: 12, color: 'var(--bad)' }}>{c.progress.overdue} overdue</div>}</> },
              { label: 'Deliverables', num: true, render: c => c.deliverables.total ? `${c.deliverables.done} / ${c.deliverables.total}` : '—' },
              { label: 'Budget', num: true, render: c => money(c.budgetCents, c.currency) },
            ]} />
        );
      }}</Loaded>
      {adding && me.data && brands.data && <CampaignForm me={me.data} brands={brands.data.brands} onClose={() => setAdding(false)} onDone={id => id && go(`campaign/${id}`)} />}
    </>
  );
}

function CampaignBoard({ rows }: { rows: J[] }) {
  const cols = CAMPAIGN_STAGES.filter(s => s !== 'Archived');
  return (
    <div className="mc-board">{cols.map(s => (
      <section key={s} aria-label={s}><h4>{s} <span className="muted">({rows.filter(r => r.stage === s).length})</span></h4>
        {rows.filter(r => r.stage === s).map(r => (
          <a key={r.id} className="mc-card" href={href(`campaign/${r.id}`)}><b>{r.name}</b><div className="muted">{r.brands[0]?.path}</div><div className="muted">{r.ownerName} · {progressText(r.progress)}</div></a>
        ))}
      </section>
    ))}</div>
  );
}

function CampaignTimeline({ rows }: { rows: J[] }) {
  const dated = rows.filter(r => r.startDate && r.endDate);
  if (!dated.length) return <Empty>No campaigns with start and end dates.</Empty>;
  const min = dated.reduce((m, r) => (r.startDate < m ? r.startDate : m), dated[0].startDate), max = dated.reduce((m, r) => (r.endDate > m ? r.endDate : m), dated[0].endDate);
  const span = Math.max(1, (Date.parse(max) - Date.parse(min)) / 86400000);
  const pos = (d: string) => ((Date.parse(d) - Date.parse(min)) / 86400000 / span) * 100;
  const t = businessToday();
  return (
    <div className="mc-timeline">
      <div className="muted" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}><span>{fmtDate(min)}</span><span>{fmtDate(max)}</span></div>
      {dated.map(r => (
        <div key={r.id} className="mc-tl-row">
          <a href={href(`campaign/${r.id}`)} className="mc-tl-name">{r.name}</a>
          <div className="mc-tl-track">
            {t >= min && t <= max && <span className="mc-tl-today" style={{ left: `${pos(t)}%` }} aria-hidden="true" />}
            <span className={`mc-tl-bar s-${slug(r.stage)}`} style={{ left: `${pos(r.startDate)}%`, width: `${Math.max(1, pos(r.endDate) - pos(r.startDate))}%` }} title={`${r.stage}: ${fmtDate(r.startDate)} to ${fmtDate(r.endDate)}`}>{r.stage}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

/* ---------------- Campaign detail ---------------- */

type StageAction = { to: string; label: string; fields?: Field[]; primary?: boolean; danger?: boolean };
function stageActions(ca: J, can: J): StageAction[] {
  const s = ca.stage, out: StageAction[] = [];
  if (s === 'Draft' && can.edit) out.push({ to: 'Proposed', label: 'Propose for approval', primary: true, fields: [{ k: 'reason', l: 'Note for the approver', t: 'textarea', rows: 2 }] });
  if (s === 'Proposed' && can.edit) out.push({ to: 'Draft', label: 'Withdraw to draft' });
  if (s === 'Approved' && can.edit) out.push({ to: 'In progress', label: 'Start', primary: true });
  if (s === 'In progress' && can.edit) out.push({ to: 'Blocked', label: 'Blocked', fields: [{ k: 'reason', l: 'What is blocking it', t: 'textarea', req: true, rows: 2 }] });
  if (s === 'Blocked' && can.edit) out.push({ to: 'In progress', label: 'Unblock', primary: true });
  if (s === 'In progress' && can.manage) out.push({ to: 'Completed', label: 'Close campaign', fields: [
    { k: 'actualResults', l: 'Actual results against the target', t: 'textarea', req: true, rows: 3, help: 'With the source and date. Write “unavailable” for anything not measured; never estimate.' },
    { k: 'lessons', l: 'Lessons', t: 'textarea', rows: 2 }, { k: 'followUp', l: 'Follow-up', t: 'textarea', rows: 2 },
    ...(can.executive ? [{ k: 'exception', l: 'Exception (only if required work is still open)', t: 'textarea', rows: 2 } as Field] : []),
  ] });
  if ((s === 'Completed' || s === 'Cancelled') && can.manage) out.push({ to: 'In progress', label: 'Reopen', fields: [{ k: 'reason', l: 'Why reopen it', t: 'textarea', req: true, rows: 2 }] });
  if ((s === 'Completed' || s === 'Cancelled') && can.manage) out.push({ to: 'Archived', label: 'Archive' });
  if (!['Completed', 'Cancelled', 'Archived'].includes(s) && (can.manage || (can.edit && ['Draft', 'Proposed'].includes(s))))
    out.push({ to: 'Cancelled', label: 'Cancel campaign', danger: true, fields: [{ k: 'reason', l: 'Why cancel it', t: 'textarea', req: true, rows: 2, help: 'Open tasks are cancelled with the same reason.' }] });
  return out;
}

export function CampaignPage({ id }: { id: string }) {
  const toast = useToast();
  const me = useMe(), brands = useBrands();
  const d = useLoad(() => api.get<J>(`/api/mcc/campaigns/${id}`), [id]);
  const tpl = useLoad(() => api.get<{ templates: J[] }>('/api/mcc/templates'), []);
  const [tab, setTab] = useState<'plan' | 'work' | 'content' | 'specialist' | 'results' | 'history'>('plan');
  const [act, setAct] = useState<StageAction | null>(null);
  const [modal, setModal] = useState<'' | 'edit' | 'generate' | 'content' | 'decide'>('');
  return (
    <Loaded state={d}>{x => {
      const ca = x.campaign, can = x.can;
      const pending = x.approvals.find((p: J) => p.decision === 'Pending');
      return (
        <>
          <PageHead title={ca.name} crumb={crumb} sub={<><Stage s={ca.stage} /> {ca.brands.map((b: J) => b.path).join('; ')}</>}
            actions={<>
              {can.decide && pending && <button className="btn primary" onClick={() => setModal('decide')}>Decide</button>}
              {stageActions(ca, can).map(a => <button key={a.to + a.label} className={`btn ${a.primary ? 'primary' : 'ghost'}${a.danger ? ' danger' : ''}`} onClick={() => setAct(a)}>{a.label}</button>)}
              {can.edit && !['Completed', 'Cancelled', 'Archived'].includes(ca.stage) && <button className="btn ghost" onClick={() => setModal('edit')}>Edit</button>}
              <DeleteRecord type="campaign" id={ca.id} small={false} onDone={() => go('campaigns')} />
            </>} />
          {x.legal.length > 0 && <div className="warnbox"><b>Legal marketing gate:</b> {x.legal.join(' ')}</div>}
          {ca.stage === 'Blocked' && <div className="warnbox"><b>Blocked:</b> {ca.blockedReason}</div>}
          {pending && <div className="infobox">Waiting for {pending.kind.toLowerCase()} since {fmtDateTime(pending.requestedAt)}{pending.note ? `: “${pending.note}”` : ''}.</div>}
          <div className="tabs">{([['plan', 'Plan'], ['work', `Tasks (${x.tasks.length})`], ['content', `Content (${x.content.length})`], ...(hasSpecialist(ca.campaignType ?? '') ? [['specialist', ca.campaignType]] : []), ['results', 'Results and spend'], ['history', 'History']] as [typeof tab, string][]).map(([k, l]) =>
            <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}</div>
          {tab === 'plan' && <>
            <div className="cols2">
              <section className="card"><h3>Proposal</h3>
                <DefList items={[
                  ['Objective', ca.objective], ['Audience', ca.audience], ['Market', ca.market], ['Type', ca.campaignType], ['Practice area', ca.practiceArea],
                  ['Dates', ca.startDate ? `${fmtDate(ca.startDate)} to ${fmtDate(ca.endDate)}` : ''], ['Owner', ca.ownerName], ['Supervisor', ca.supervisorName], ['Priority', ca.priority],
                  ['Expected deliverables', ca.expectedDeliverables && <span style={{ whiteSpace: 'pre-wrap' }}>{ca.expectedDeliverables}</span>],
                  ['Needs designated approval', ca.sensitive.join(', ')], ['Notes', ca.notes && <span style={{ whiteSpace: 'pre-wrap' }}>{ca.notes}</span>],
                ]} />
              </section>
              <section className="card"><h3>Measurement and budget</h3>
                <DefList items={[
                  ['Target metric', ca.metric], ['Baseline', ca.baseline], ['Target', ca.target], ['Budget incl. tax', money(ca.budgetCents, ca.currency)],
                  ['Cost shares', ca.brands.some((b: J) => b.allocationPct !== null) ? ca.brands.map((b: J) => `${b.path} ${b.allocationPct}%`).join('; ') : 'Not allocated'],
                  ['Approved', ca.approvedAt ? `${fmtDateTime(ca.approvedAt)} by ${ca.approvedByName}` : ''], ['Progress', progressText(x.campaign.progress)],
                  ...(ca.closedAt ? [['Actual results', ca.actualResults], ['Lessons', ca.lessons], ['Follow-up', ca.followUp], ['Closed with exception', ca.closeException], ['Cancelled because', ca.cancelReason]] as [string, ReactNode][] : []),
                ]} />
              </section>
            </div>
            <section className="card"><h3>Approvals</h3>
              <DataTable rows={x.approvals} rowKey={(p: J) => p.id} empty="Not proposed yet." columns={[
                { label: 'Requested', render: (p: J) => `${fmtDateTime(p.requestedAt)} by ${p.requestedByName}` }, { label: 'Decision', render: (p: J) => <Stage s={p.decision} /> },
                { label: 'By', render: (p: J) => p.decidedByName ?? '' }, { label: 'Comment', render: (p: J) => p.comment || p.note },
              ]} />
            </section>
          </>}
          {tab === 'work' && me.data && <section className="card">
            {can.edit && ['Approved', 'In progress', 'Blocked'].includes(ca.stage) && <p style={{ marginTop: 0 }}><button className="btn sm" onClick={() => setModal('generate')}>Add tasks from a template</button></p>}
            <TaskTable me={me.data} tasks={x.tasks} onChange={d.reload} showCampaign={false} campaignId={can.edit && !['Completed', 'Cancelled', 'Archived'].includes(ca.stage) ? ca.id : undefined} />
          </section>}
          {tab === 'content' && <section className="card">
            {can.edit && !['Completed', 'Cancelled', 'Archived'].includes(ca.stage) && <p style={{ marginTop: 0 }}><button className="btn sm" onClick={() => setModal('content')}>Add content</button></p>}
            <DataTable rows={x.content} rowKey={(c: J) => c.id} no={(c: J) => c.number} empty="No content yet. One content brief can have a deliverable for each channel." columns={[
              { label: 'Content', render: (c: J) => <a href={href(`mc-content/${c.id}`)}><strong>{c.title}</strong></a> }, { label: 'Brand', render: (c: J) => c.brandPath },
              { label: 'Proposed date', render: (c: J) => c.proposedDate ? fmtDate(c.proposedDate) : '—' },
              { label: 'Deliverables', render: (c: J) => c.deliverables.length ? c.deliverables.map((dl: J) => <div key={dl.id} style={{ fontSize: 13 }}>{dl.platform}: <Stage s={dl.stage} /></div>) : <span className="muted">None</span> },
            ]} />
          </section>}
          {tab === 'specialist' && <SpecialistPanel campaignId={ca.id} />}
          {tab === 'results' && <><ObjectivesPanel type="campaign" id={ca.id} /><CampaignResults id={ca.id} /></>}
          {tab === 'history' && <section className="card"><HistoryList items={x.history} /></section>}
          {act && <FormModal title={act.label} fields={act.fields ?? []} submitLabel={act.label} onClose={() => setAct(null)}
            intro={!act.fields ? <p style={{ marginTop: 0 }}>{act.label}: {ca.name}?</p> : undefined}
            onSubmit={async v => { await api.post(`/api/mcc/campaigns/${ca.id}/stage`, { to: act.to, reason: v.reason ?? '', actualResults: v.actualResults ?? '', lessons: v.lessons ?? '', followUp: v.followUp ?? '', exception: v.exception ?? '' }); toast('Saved.'); d.reload(); }} />}
          {modal === 'edit' && me.data && brands.data && <CampaignForm me={me.data} brands={brands.data.brands} campaign={ca} onClose={() => setModal('')} onDone={d.reload} />}
          {modal === 'generate' && tpl.data && <FormModal title="Add tasks from a template" onClose={() => setModal('')} submitLabel="Add tasks"
            fields={[{ k: 'templateId', l: 'Template', t: 'select', req: true, o: tpl.data.templates.filter(t => t.active).map(t => [t.id, `${t.name} (${t.items.length} tasks)`] as [string, string]) }]}
            note="Tasks are assigned to the campaign owner, due from the start date, and wait on the steps before them. Edit any of them afterwards."
            onSubmit={async v => { const r = await api.post(`/api/mcc/campaigns/${ca.id}/generate`, v); toast(`${plural(r.created, 'task')} added.`); d.reload(); }} />}
          {modal === 'content' && me.data && brands.data && <ContentForm me={me.data} brands={brands.data.brands} campaign={ca} onClose={() => setModal('')} onDone={nid => nid && go(`mc-content/${nid}`)} />}
          {modal === 'decide' && pending && <Decide approval={{ ...pending, title: ca.name }} onClose={() => setModal('')} onDone={d.reload} />}
        </>
      );
    }}</Loaded>
  );
}

/* ---------------- Content production ---------------- */

function ContentForm({ me, brands, campaign, content, onClose, onDone }: { me: McMe; brands: BrandLite[]; campaign?: J; content?: J; onClose: () => void; onDone: (id?: string) => void }) {
  const toast = useToast();
  const campaigns = useLoad(() => api.get<{ campaigns: J[] }>('/api/mcc/campaigns'), []);
  const under = (ids: string[]) => { const set = new Set(ids); let grew = true; while (grew) { grew = false; for (const b of brands) if (b.parentId && set.has(b.parentId) && !set.has(b.id)) { set.add(b.id); grew = true; } } return set; };
  const fields = (v: Values): Field[] => {
    const camp = campaign ?? campaigns.data?.campaigns.find(c => c.id === v.campaignId);
    const allowed = camp ? under(camp.brands.map((b: J) => b.id)) : null;
    return [
      { k: 'title', l: 'Title', req: true, full: true },
      ...(!campaign ? [{ k: 'campaignId', l: 'Campaign', t: 'select', blank: 'None (standalone content)', o: (campaigns.data?.campaigns ?? []).filter(c => !['Completed', 'Cancelled', 'Archived'].includes(c.stage)).map(c => [c.id, c.name] as [string, string]) } as Field] : []),
      { k: 'brandId', l: 'Brand or market', t: 'select', req: true, o: brandOptions(brands, b => b.status !== 'Archived' && (!allowed || allowed.has(b.id)) && (isEditor(me) || me.scope.includes(b.id))) },
      { k: 'ownerId', l: 'Owner', t: 'select', o: people(me), blank: 'Not assigned' }, { k: 'writerId', l: 'Writer', t: 'select', o: people(me), blank: 'Not assigned' },
      { k: 'designerId', l: 'Designer / editor', t: 'select', o: people(me), blank: 'Not assigned' }, { k: 'proposedDate', l: 'Proposed publish date', t: 'date' },
      { k: 'audience', l: 'Audience' }, { k: 'format', l: 'Format', help: 'For example carousel, reel, article, newsletter.' },
      { k: 'purpose', l: 'Purpose', t: 'textarea', rows: 2 }, { k: 'coreMessage', l: 'Core message', t: 'textarea', rows: 2 }, { k: 'cta', l: 'Call to action' },
      { k: 'sources', l: 'Source references', t: 'textarea', rows: 2, help: 'Where facts and claims come from. No client confidential material.' },
      { k: 'sensitive', l: 'Needs designated approval', t: 'multi', o: SENSITIVE_FLAGS },
    ];
  };
  const [vals] = useState<Values>(() => content ? { ...content } : { campaignId: campaign?.id ?? '', brandId: campaign?.brands.find((b: J) => b.isPrimary)?.id ?? '', ownerId: '', sensitive: [] });
  if (!campaigns.data && !campaign) return null;
  return <ContentFormInner fields={fields} initial={vals} title={content ? 'Edit content brief' : 'New content brief'} onClose={onClose} onSubmit={async v => {
    const payload = { title: v.title, campaignId: campaign?.id ?? (v.campaignId || null), brandId: v.brandId, audience: v.audience ?? '', purpose: v.purpose ?? '', coreMessage: v.coreMessage ?? '', cta: v.cta ?? '',
      sources: v.sources ?? '', format: v.format ?? '', proposedDate: v.proposedDate ?? '', ownerId: v.ownerId || null, writerId: v.writerId || null, designerId: v.designerId || null, sensitive: v.sensitive ?? [] };
    if (content) { await api.put(`/api/mcc/content/${content.id}`, { ...payload, status: content.status, cancelReason: content.cancelReason ?? '', rev: content.rev }); toast('Saved.'); onDone(); }
    else { const r = await api.post<{ id: string }>('/api/mcc/content', payload); toast('Content brief created.'); onDone(r.id); }
  }} />;
}
/** The form's fields depend on the campaign chosen, so they are worked out from the live values. */
function ContentFormInner({ fields, initial, title, onClose, onSubmit }: { fields: (v: Values) => Field[]; initial: Values; title: string; onClose: () => void; onSubmit: (v: Values) => Promise<void> }) {
  const [campaignId, setCampaignId] = useState(initial.campaignId ?? '');
  const list = fields({ ...initial, campaignId });
  return <FormModal key={campaignId} title={title} fields={list.map(f => f.k === 'campaignId' ? { ...f, help: 'Changing the campaign narrows the brands.' } : f)} initial={{ ...initial, campaignId }} onClose={onClose}
    live={v => { if ((v.campaignId ?? '') !== campaignId) setTimeout(() => setCampaignId(v.campaignId ?? ''), 0); return null; }} onSubmit={onSubmit} />;
}

export function ContentProduction() {
  const me = useMe(), brands = useBrands();
  const d = useLoad(() => api.get<{ content: J[] }>('/api/mcc/content'), []);
  const [adding, setAdding] = useState(false);
  const [show, setShow] = useState('Active');
  return (
    <>
      <PageHead title="Content production" crumb="Marketing Command Centre" sub="Brief → draft → creative → review → approval → scheduled → published → verified → results. One brief can have a deliverable for each channel."
        actions={<button className="btn primary" onClick={() => setAdding(true)}>New content brief</button>} />
      <div className="toolbar"><select aria-label="Status" value={show} onChange={e => setShow(e.target.value)}><option value="Active">Active</option><option value="">All</option><option value="Complete">Complete</option><option value="Cancelled">Cancelled</option></select></div>
      <Loaded state={d}>{({ content }) => (
        <DataTable rows={content.filter(c => !show || c.status === show)} rowKey={c => c.id} no={c => c.number} empty="No content yet."
          search={{ placeholder: 'Search content', text: c => [c.title, c.brandPath, c.campaignName, c.ownerName].join(' ') }}
          columns={[
            { label: 'Content', render: c => <a href={href(`mc-content/${c.id}`)}><strong>{c.title}</strong></a> }, { label: 'Brand', render: c => c.brandPath },
            { label: 'Campaign', render: c => c.campaignId ? <a href={href(`campaign/${c.campaignId}`)}>{c.campaignName}</a> : <span className="muted">Standalone</span> },
            { label: 'Owner', render: c => c.ownerName ?? <span className="muted">—</span> }, { label: 'Proposed date', render: c => c.proposedDate ? fmtDate(c.proposedDate) : '—' },
            { label: 'Deliverables verified', num: true, render: c => c.deliverables ? `${c.done} / ${c.deliverables}` : '—' },
          ]} />
      )}</Loaded>
      {adding && me.data && brands.data && <ContentForm me={me.data} brands={brands.data.brands} onClose={() => setAdding(false)} onDone={id => id && go(`mc-content/${id}`)} />}
    </>
  );
}

export function ContentPage({ id }: { id: string }) {
  const toast = useToast();
  const me = useMe(), brands = useBrands();
  const d = useLoad(() => api.get<J>(`/api/mcc/content/${id}`), [id]);
  const channels = useLoad(() => api.get<{ channels: J[] }>('/api/mcc/channels'), []);
  const [modal, setModal] = useState<'' | 'edit' | 'add'>('');
  return (
    <Loaded state={d}>{x => {
      const co = x.content;
      return (
        <>
          <PageHead title={co.title} crumb={co.campaignId ? <a href={href(`campaign/${co.campaignId}`)}>{co.campaignName}</a> : <a href={href('mc-production')}>Content production</a>}
            sub={<>{co.brandPath} · {co.status}{co.sensitive.length > 0 && <> · <Pill cls="warn">Needs compliance review: {co.sensitive.join(', ')}</Pill></>}</>}
            actions={<>{x.canEdit && <><button className="btn ghost" onClick={() => setModal('edit')}>Edit brief</button>{co.status === 'Active' && <button className="btn primary" onClick={() => setModal('add')}>Add channel deliverable</button>}</>}
              <DeleteRecord type="mc-content" id={co.id} small={false} onDone={() => go(co.campaignId ? `campaign/${co.campaignId}` : 'mc-production')} /></>} />
          <section className="card"><h3>Brief</h3>
            <DefList items={[['Audience', co.audience], ['Purpose', co.purpose], ['Core message', co.coreMessage], ['Call to action', co.cta], ['Format', co.format],
              ['Proposed date', co.proposedDate && fmtDate(co.proposedDate)], ['Owner', co.ownerName], ['Writer', co.writerName], ['Designer / editor', co.designerName], ['Sources', co.sources]]} />
          </section>
          {!x.deliverables.length ? <Empty>No channel deliverables yet. Add one for each channel this content goes to; each gets its own copy, approval, schedule and proof of publication.</Empty>
            : x.deliverables.map((dl: J) => <DeliverableCard key={dl.id} dl={dl} me={me.data} onChange={d.reload} toast={toast} />)}
          <section className="card"><h3>History</h3><HistoryList items={x.history} /></section>
          {modal === 'edit' && me.data && brands.data && <ContentForm me={me.data} brands={brands.data.brands} content={co} onClose={() => setModal('')} onDone={d.reload} />}
          {modal === 'add' && me.data && brands.data && channels.data && <FormModal title="Add a channel deliverable" onClose={() => setModal('')} fields={[
            { k: 'channelId', l: 'Channel', t: 'select', req: true, o: channels.data.channels.filter(c => c.status !== 'Archived').map(c => [c.id, `${c.platform}: ${c.accountName || c.handle || c.url} (${c.brands.map((b: J) => b.path).join('; ')})`] as [string, string]) },
            { k: 'brandId', l: 'Brand or market', t: 'select', o: brandOptions(brands.data.brands, b => b.status !== 'Archived'), blank: co.brandPath },
            { k: 'ownerId', l: 'Owner', t: 'select', o: people(me.data), blank: 'The content owner' }, { k: 'dueDate', l: 'Due date', t: 'date' },
            { k: 'timezone', l: 'Time zone', help: 'Scheduled times are in this zone.' }, { k: 'utmCampaign', l: 'utm_campaign' }, { k: 'utmContent', l: 'utm_content' },
            { k: 'required', l: 'Required', t: 'check', cl: 'Must be verified (or cancelled with a reason) before the campaign closes' },
          ]} initial={{ required: true, timezone: 'America/Toronto' }} onSubmit={async v => {
            await api.post(`/api/mcc/content/${co.id}/deliverables`, { channelId: v.channelId, brandId: v.brandId || null, ownerId: v.ownerId || null, dueDate: v.dueDate ?? '', required: !!v.required, timezone: v.timezone || 'America/Toronto', utmCampaign: v.utmCampaign ?? '', utmContent: v.utmContent ?? '' });
            toast('Deliverable added.'); d.reload();
          }} />}
        </>
      );
    }}</Loaded>
  );
}

function DeliverableCard({ dl, me, onChange, toast }: { dl: J; me?: McMe; onChange: () => void; toast: (t: string) => void }) {
  const [modal, setModal] = useState<'' | 'version' | 'request' | 'schedule' | 'published' | 'fail' | 'retry' | 'results' | 'cancel' | 'edit' | 'versions'>('');
  const [decide, setDecide] = useState<J | null>(null);
  const owner = isOwner(useSession().me);
  const cur = dl.versions[0];
  const s = dl.stage;
  const act = (action: string, extra: J = {}) => api.post(`/api/mcc/deliverables/${dl.id}/action`, { action, rev: dl.rev, ...extra }).then(() => { toast('Saved.'); onChange(); });
  const closed = DONE_DELIVERABLE_STAGES.includes(s);
  const pending = dl.approvals.filter((a: J) => a.decision === 'Pending');
  return (
    <section className="card mc-del">
      <h3>{dl.platform}: {dl.accountName || dl.handle} <Stage s={s} /> {!dl.required && <Pill>Optional</Pill>}</h3>
      <p className="muted" style={{ marginTop: 0 }}>{dl.brandPath} · Owner {dl.ownerName ?? 'not assigned'}{dl.dueDate ? ` · due ${fmtDate(dl.dueDate)}` : ''}{dl.scheduledAt ? ` · scheduled ${dl.scheduledAt.replace('T', ' ')} (${dl.timezone})` : ''}</p>
      {dl.problems.length > 0 && !closed && ['Ready to schedule', 'Final approval', 'Failed'].includes(s) && <div className="warnbox"><b>Can’t schedule yet:</b> {dl.problems.join(' ')}</div>}
      {s === 'Failed' && <div className="warnbox"><b>Failed:</b> {dl.failureReason}</div>}
      {cur ? <div className="mc-version">
        <div className="muted" style={{ fontSize: 12 }}>Version {cur.version} · {cur.createdByName} · {fmtDateTime(cur.createdAt)}{dl.versions.length > 1 && <> · <button className="linkbtn" onClick={() => setModal('versions')}>all {dl.versions.length} versions</button></>}</div>
        {cur.copy && <div style={{ whiteSpace: 'pre-wrap', margin: '6px 0' }}>{cur.copy}</div>}
        <DefList items={[['Creative', cur.assetLink && <a href={cur.assetLink} target="_blank" rel="noopener noreferrer">Open ↗</a>], ['Alt text / captions', cur.altText], ['Link', cur.linkUrl]]} />
      </div> : <p className="muted">No copy drafted yet.</p>}
      {dl.approvals.length > 0 && <ul className="mc-log">{dl.approvals.slice(0, 6).map((a: J) => (
        <li key={a.id}>{a.kind} of v{a.version}: <Stage s={a.decision} /> <span className="muted">{a.decidedByName ? `${a.decidedByName}, ${fmtDateTime(a.decidedAt)}` : `requested by ${a.requestedByName}${a.reviewerName ? `, for ${a.reviewerName}` : ''}`}</span>{a.comment && <div style={{ fontSize: 13 }}>“{a.comment}”</div>}
          {a.decision === 'Pending' && dl.canDecide.find((c: J) => c.id === a.id)?.ok && <button className="btn sm primary" style={{ marginLeft: 8 }} onClick={() => setDecide(a)}>Decide</button>}</li>
      ))}</ul>}
      {dl.publishedUrl && <p>Public link: <a href={dl.publishedUrl} target="_blank" rel="noopener noreferrer">{dl.publishedUrl} ↗</a>{dl.verifiedAt && <span className="muted"> · verified {fmtDateTime(dl.verifiedAt)} by {dl.verifiedByName}</span>}</p>}
      {dl.externalId && <p className="muted">SocialPilot / scheduling reference: {dl.externalId}</p>}
      {dl.results && <p><b>Results:</b> <span style={{ whiteSpace: 'pre-wrap' }}>{dl.results}</span></p>}
      {!closed && <div className="mc-acts">
        {!['Published – unverified'].includes(s) && <button className="btn sm" onClick={() => setModal('version')}>{cur ? 'New version' : 'Draft copy'}</button>}
        {PRODUCTION_STAGES.includes(s) && s !== 'Changes requested' && (['Draft copy', 'Creative'] as const).filter(x => x !== s).map(x => <button key={x} className="btn sm ghost" onClick={() => act('stage', { stage: x }).catch(e => toast(e.message))}>Move to {x.toLowerCase()}</button>)}
        {cur && !['Ready to schedule', 'Scheduled', 'Published – unverified'].includes(s) && <button className="btn sm ghost" onClick={() => setModal('request')}>Request review</button>}
        {(s === 'Ready to schedule' || s === 'Scheduled') && <button className="btn sm primary" onClick={() => setModal('schedule')}>{s === 'Scheduled' ? 'Reschedule' : 'Schedule'}</button>}
        {s === 'Scheduled' && <button className="btn sm primary" onClick={() => setModal('published')}>Mark published</button>}
        {s === 'Published – unverified' && <button className="btn sm primary" onClick={() => act('verify').catch(e => toast(e.message))}>Verify public post</button>}
        {['Scheduled', 'Published – unverified'].includes(s) && <button className="btn sm ghost danger" onClick={() => setModal('fail')}>Failed</button>}
        {s === 'Failed' && <button className="btn sm" onClick={() => setModal('retry')}>Retry</button>}
        <button className="btn sm ghost" onClick={() => setModal('edit')}>Owner and due date</button>
        <button className="btn sm ghost danger" onClick={() => setModal('cancel')}>Cancel</button>
        <DeleteRecord type="mc-deliverable" id={dl.id} onDone={onChange} />
      </div>}
      {closed && owner && <div className="mc-acts"><DeleteRecord type="mc-deliverable" id={dl.id} onDone={onChange} /></div>}
      {(s === 'Published – verified' || s === 'Performance reviewed') && <div className="mc-acts"><button className="btn sm" onClick={() => setModal('results')}>{dl.results ? 'Update results' : 'Record results'}</button></div>}
      {pending.length > 0 && <p className="muted" style={{ fontSize: 12 }}>Changing the copy now replaces version {dl.version}; its pending reviews stop counting.</p>}

      {modal === 'version' && <FormModal title={`${dl.platform}: version ${dl.version + 1}`} onClose={() => setModal('')} initial={cur ? { copy: cur.copy, assetLink: cur.assetLink, altText: cur.altText, linkUrl: cur.linkUrl } : {}}
        intro={dl.version > 0 && !PRODUCTION_STAGES.includes(s) ? <div className="warnbox">Saving a new version cancels the approvals of version {dl.version}{s === 'Scheduled' ? ' and you must update or remove the scheduled post in SocialPilot' : ''}.</div> : undefined}
        fields={[{ k: 'copy', l: 'Copy', t: 'textarea', rows: 8 }, { k: 'assetLink', l: 'Creative (Canva or file link)', t: 'url', full: true }, { k: 'altText', l: 'Alt text / captions', t: 'textarea', rows: 2 },
          { k: 'linkUrl', l: 'Link in the post', t: 'url', full: true }, { k: 'note', l: 'What changed' }]}
        onSubmit={async v => { await api.post(`/api/mcc/deliverables/${dl.id}/versions`, { copy: v.copy ?? '', assetLink: v.assetLink ?? '', altText: v.altText ?? '', linkUrl: v.linkUrl ?? '', note: v.note ?? '', rev: dl.rev }); toast('Version saved.'); onChange(); }} />}
      {modal === 'request' && <FormModal title={`Request a review of version ${dl.version}`} onClose={() => setModal('')} initial={{ kind: 'Final approval' }}
        fields={[{ k: 'kind', l: 'Kind', t: 'select', o: APPROVAL_KINDS, blank: false, help: 'Sensitive content needs a compliance review before final approval.' }, { k: 'reviewerId', l: 'Reviewer', t: 'select', o: people(me), blank: 'Whoever may decide' },
          { k: 'dueDate', l: 'Decision needed by', t: 'date' }, { k: 'note', l: 'Note', t: 'textarea', rows: 2 }]}
        onSubmit={async v => { await act('request', { kind: v.kind, reviewerId: v.reviewerId || null, dueDate: v.dueDate ?? '', note: v.note ?? '' }); }} />}
      {modal === 'schedule' && <FormModal title="Schedule" onClose={() => setModal('')} initial={{ date: dl.scheduledAt?.slice(0, 10) ?? '', time: dl.scheduledAt?.slice(11, 16) ?? '', externalId: dl.externalId }}
        intro={dl.problems.length ? <div className="warnbox">{dl.problems.join(' ')}</div> : <p className="muted" style={{ marginTop: 0 }}>Schedule it in SocialPilot (or the platform), then record it here. Times are {dl.timezone}.</p>}
        fields={[{ k: 'date', l: 'Date', t: 'date', req: true }, { k: 'time', l: 'Time (24-hour, e.g. 09:30)', req: true }, { k: 'externalId', l: 'SocialPilot post ID or link', full: true },
          ...(s === 'Failed' ? [{ k: 'confirm', l: 'Duplicate check', t: 'check', cl: 'I checked the failed post isn’t already live' } as Field] : [])]}
        onSubmit={async v => { if (!/^\d{2}:\d{2}$/.test(v.time ?? '')) throw new Error('Enter the time as HH:MM, for example 09:30.'); await act('schedule', { scheduledAt: `${v.date}T${v.time}`, externalId: v.externalId ?? '', confirmNoDuplicate: !!v.confirm }); }} />}
      {modal === 'published' && <FormModal title="Mark published" onClose={() => setModal('')} fields={[{ k: 'publishedUrl', l: 'Public link', t: 'url', req: true, full: true }]}
        note="Then check the public post (link, caption, creative and accessibility) and verify it." onSubmit={async v => { await act('published', { publishedUrl: v.publishedUrl }); }} />}
      {modal === 'fail' && <FormModal title="Post failed" onClose={() => setModal('')} fields={[{ k: 'reason', l: 'What went wrong', t: 'textarea', req: true, rows: 3, help: 'Pause or remove the post where authorized, then correct and reapprove.' }]} onSubmit={async v => { await act('fail', { reason: v.reason }); }} />}
      {modal === 'retry' && <FormModal title="Retry" onClose={() => setModal('')} fields={[{ k: 'confirm', l: 'Duplicate check', t: 'check', req: true, cl: 'I checked the failed post isn’t already live' }]} onSubmit={async () => { await act('retry', { confirmNoDuplicate: true }); }} />}
      {modal === 'results' && <FormModal title="Results" onClose={() => setModal('')} initial={{ results: dl.results }} fields={[{ k: 'results', l: 'Results with source and date', t: 'textarea', req: true, rows: 4, help: 'For example: “7 days, LinkedIn analytics, 12 Dec: 1,240 impressions, 31 clicks.” Write “unavailable” rather than estimating.' }]}
        onSubmit={async v => { await act('results', { results: v.results }); }} />}
      {modal === 'cancel' && <FormModal title="Cancel this deliverable" onClose={() => setModal('')} fields={[{ k: 'reason', l: 'Why', t: 'textarea', req: true, rows: 2 }]} onSubmit={async v => { await act('cancel', { reason: v.reason }); }} />}
      {modal === 'edit' && <FormModal title="Owner and due date" onClose={() => setModal('')} initial={{ ownerId: dl.ownerId ?? '', dueDate: dl.dueDate, required: dl.required }}
        fields={[{ k: 'ownerId', l: 'Owner', t: 'select', o: people(me), blank: 'Not assigned' }, { k: 'dueDate', l: 'Due date', t: 'date' }, { k: 'required', l: 'Required', t: 'check', cl: 'Required before the campaign closes' }]}
        onSubmit={async v => { await act('edit', { ownerId: v.ownerId || null, dueDate: v.dueDate ?? '', required: !!v.required }); }} />}
      {modal === 'versions' && <Modal title={`${dl.platform}: all versions`} onClose={() => setModal('')}>{dl.versions.map((v: J) => (
        <div key={v.id} className="mc-version" style={{ marginBottom: 12 }}><div className="muted" style={{ fontSize: 12 }}>Version {v.version} · {v.createdByName} · {fmtDateTime(v.createdAt)}{v.note ? ` · ${v.note}` : ''}</div><div style={{ whiteSpace: 'pre-wrap' }}>{v.copy}</div>{v.assetLink && <a href={v.assetLink} target="_blank" rel="noopener noreferrer">Creative ↗</a>}</div>
      ))}</Modal>}
      {decide && <Decide approval={{ ...decide, title: `${dl.platform}: version ${decide.version}` }} onClose={() => setDecide(null)} onDone={onChange} />}
    </section>
  );
}

/* ---------------- Approval Centre ---------------- */

function Decide({ approval, onClose, onDone }: { approval: J; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  return (
    <FormModal title={`${approval.kind}: ${approval.title}`} onClose={onClose} submitLabel="Record decision" initial={{ decision: 'Approved' }}
      intro={<p className="muted" style={{ marginTop: 0 }}>Approvers don’t change the content: approve it, or send it back with what needs to change.</p>}
      fields={[{ k: 'decision', l: 'Decision', t: 'select', blank: false, o: [['Approved', 'Approve'], ['Changes requested', 'Request changes'], ['Rejected', 'Reject']] }, { k: 'comment', l: 'Comment', t: 'textarea', rows: 3, help: 'Required when requesting changes or rejecting.' }]}
      onSubmit={async v => { await api.post(`/api/mcc/approvals/${approval.id}/decide`, { decision: v.decision, comment: v.comment ?? '' }); toast('Decision recorded.'); onDone(); }} />
  );
}

export function ApprovalCentre() {
  const toast = useToast();
  const me = useMe();
  const [show, setShow] = useState<'pending' | 'all'>('pending');
  const d = useLoad(() => api.get<{ approvals: J[] }>(`/api/mcc/approvals?show=${show}`), [show]);
  const [decide, setDecide] = useState<J | null>(null), [assign, setAssign] = useState<J | null>(null);
  return (
    <>
      <PageHead title="Approval centre" crumb="Marketing Command Centre" sub="Each decision binds to the exact version shown. A later edit makes a new version, which needs its own approval." />
      <div className="tabs">{([['pending', 'Waiting'], ['all', 'All decisions']] as const).map(([k, l]) => <button key={k} className={show === k ? 'on' : ''} onClick={() => setShow(k)}>{l}</button>)}</div>
      <Loaded state={d}>{({ approvals }) => !approvals.length ? <Empty>{show === 'pending' ? 'Nothing is waiting for approval.' : 'No decisions yet.'}</Empty> : <>{approvals.map(ap => (
        <section className="card" key={ap.id}>
          <h3>{ap.kind}: <a href={href(ap.link)}>{ap.title}</a> <Stage s={ap.decision} />{ap.decision === 'Pending' && ap.ageDays >= 2 && <> <Pill cls="bad">Waiting {ap.ageDays} days</Pill></>}</h3>
          <p className="muted" style={{ marginTop: 0 }}>Requested by {ap.requestedByName} · {fmtDateTime(ap.requestedAt)}{ap.dueDate ? ` · needed by ${fmtDate(ap.dueDate)}` : ''}{ap.reviewerName ? ` · for ${ap.reviewerName}` : ''}
            {ap.sensitive.length > 0 && <> · <Pill cls="warn">{ap.sensitive.join(', ')}</Pill></>}{ap.jurisdiction && <> · <Pill cls="warn">Legal jurisdiction</Pill></>}</p>
          {ap.note && <p>“{ap.note}”</p>}
          {ap.campaign && <DefList items={[['Brands', ap.campaign.brands.join('; ')], ['Objective', ap.campaign.objective], ['Target', ap.campaign.target], ['Budget incl. tax', money(ap.campaign.budgetCents, ap.campaign.currency)]]} />}
          {ap.content && <DefList items={[['Core message', ap.content.coreMessage], ['Call to action', ap.content.cta], ['Audience', ap.content.audience]]} />}
          {ap.version && <div className="mc-version"><div className="muted" style={{ fontSize: 12 }}>Version {ap.versionNo}{ap.currentVersion !== ap.versionNo ? ` (now replaced by version ${ap.currentVersion})` : ''}</div>
            <div style={{ whiteSpace: 'pre-wrap', margin: '6px 0' }}>{ap.version.copy}</div>
            <DefList items={[['Creative', ap.version.assetLink && <a href={ap.version.assetLink} target="_blank" rel="noopener noreferrer">Open ↗</a>], ['Alt text / captions', ap.version.altText], ['Link', ap.version.linkUrl]]} /></div>}
          {ap.decision !== 'Pending' && <p>{ap.decidedByName ? `${ap.decidedByName}, ${fmtDateTime(ap.decidedAt)}` : fmtDateTime(ap.decidedAt)}{ap.comment ? `: “${ap.comment}”` : ''}</p>}
          {ap.decision === 'Pending' && <div className="mc-acts">
            {ap.mayDecide ? <button className="btn primary sm" onClick={() => setDecide(ap)}>Decide</button> : <span className="muted">Waiting for {ap.kind === 'Internal review' ? 'a reviewer' : 'the executive'}.</span>}
            {(me.data?.role === 'Executive' || (me.data?.role === 'Manager' && ap.kind === 'Internal review')) && <button className="btn ghost sm" onClick={() => setAssign(ap)}>{me.data?.role === 'Executive' ? 'Delegate' : 'Assign reviewer'}</button>}
          </div>}
        </section>
      ))}</>}</Loaded>
      {decide && <Decide approval={decide} onClose={() => setDecide(null)} onDone={d.reload} />}
      {assign && me.data && <FormModal title={`${me.data.role === 'Executive' ? 'Delegate' : 'Assign'}: ${assign.title}`} onClose={() => setAssign(null)} fields={[{ k: 'reviewerId', l: 'Reviewer', t: 'select', req: true, o: people(me.data) }]}
        note={me.data.role === 'Executive' ? 'The person you choose may make this one decision for you. It is recorded as delegated.' : undefined}
        onSubmit={async v => { await api.post(`/api/mcc/approvals/${assign.id}/assign`, v); toast('Assigned.'); d.reload(); }} />}
    </>
  );
}

/* ---------------- Content calendar ---------------- */

const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
const addMonths = (d: string, n: number) => { const [y, m] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 10); };
const KIND_CLS: Record<string, string> = { Planned: '', Approved: 'campaign', Scheduled: 'follow', Published: 'work', 'Campaign starts': 'campaign', 'Campaign ends': 'campaign', 'Task due': '', 'Overdue task': 'firm' };

export function ContentCalendar() {
  const me = useMe(), brands = useBrands();
  const channels = useLoad(() => api.get<{ channels: J[] }>('/api/mcc/channels'), []);
  const campaigns = useLoad(() => api.get<{ campaigns: J[] }>('/api/mcc/campaigns'), []);
  const [month, setMonth] = useState(monthStart(businessToday()));
  const [view, setView] = useState<'month' | 'list'>('month');
  const [f, setF] = useState({ brand: '', channel: '', campaign: '', owner: '' });
  const from = month;
  const last = new Date(Date.parse(addMonths(month, 1)) - 86400000).toISOString().slice(0, 10);
  const q = new URLSearchParams({ from, to: last, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)) }).toString();
  const d = useLoad(() => api.get<{ items: J[] }>(`/api/mcc/calendar?${q}`), [q]);
  const days = useMemo(() => {
    const first = new Date(`${month}T12:00:00Z`), lead = first.getUTCDay();
    const start = new Date(first.getTime() - lead * 86400000);
    return Array.from({ length: 42 }, (_, i) => new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10));
  }, [month]);
  const today = businessToday();
  return (
    <>
      <PageHead title="Content calendar" crumb="Marketing Command Centre" sub="Planned, approved, scheduled and published content across all brands, with campaign dates and task deadlines. Change dates on the content itself; every change is recorded." />
      <div className="toolbar">
        <button className="btn sm ghost" onClick={() => setMonth(addMonths(month, -1))} aria-label="Previous month">‹</button>
        <b>{new Date(`${month}T12:00:00Z`).toLocaleDateString('en-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' })}</b>
        <button className="btn sm ghost" onClick={() => setMonth(addMonths(month, 1))} aria-label="Next month">›</button>
        <button className="btn sm ghost" onClick={() => setMonth(monthStart(today))}>This month</button>
        <div className="tabs" style={{ margin: 0 }}>{([['month', 'Month'], ['list', 'List']] as const).map(([k, l]) => <button key={k} className={view === k ? 'on' : ''} onClick={() => setView(k)}>{l}</button>)}</div>
      </div>
      <div className="toolbar">
        <select aria-label="Brand or jurisdiction" value={f.brand} onChange={e => setF({ ...f, brand: e.target.value })}><option value="">All brands and jurisdictions</option>{brandOptions(brands.data?.brands ?? [], () => true).map(([id, p]) => <option key={id} value={id}>{p}</option>)}</select>
        <select aria-label="Channel" value={f.channel} onChange={e => setF({ ...f, channel: e.target.value })}><option value="">All channels</option>{(channels.data?.channels ?? []).map(c => <option key={c.id} value={c.id}>{c.platform}: {c.accountName || c.handle || c.url}</option>)}</select>
        <select aria-label="Campaign" value={f.campaign} onChange={e => setF({ ...f, campaign: e.target.value })}><option value="">All campaigns</option>{(campaigns.data?.campaigns ?? []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        <select aria-label="Owner" value={f.owner} onChange={e => setF({ ...f, owner: e.target.value })}><option value="">Everyone</option>{people(me.data).map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select>
      </div>
      <Loaded state={d}>{({ items }) => view === 'list' ? (
        <DataTable rows={items} rowKey={(i: J) => `${i.type}${i.link}${i.date}${i.title}`} empty="Nothing this month." columns={[
          { label: 'Date', render: (i: J) => <>{fmtDate(i.date)}{i.time && <div className="muted">{i.time} {i.timezone}</div>}</> }, { label: 'What', render: (i: J) => <a href={href(i.link)}>{i.title}</a> },
          { label: 'Kind', render: (i: J) => i.kind }, { label: 'Status', render: (i: J) => <Stage s={i.status} /> }, { label: 'Brand', render: (i: J) => i.brand }, { label: 'Owner', render: (i: J) => i.owner ?? '' },
        ]} />
      ) : (
        <div style={{ overflowX: 'auto' }}><div className="cal-grid">
          {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(w => <div key={w} className="dow">{w}</div>)}
          {days.map(day => (
            <div key={day} className={`day${day.slice(0, 7) !== month.slice(0, 7) ? ' out' : ''}${day === today ? ' today' : ''}`}>
              <span className="n">{Number(day.slice(8))}</span>
              {items.filter((i: J) => i.date === day).map((i: J, n: number) => <a key={n} className={`chip ${KIND_CLS[i.kind] ?? ''}`} href={href(i.link)} title={`${i.kind}: ${i.title} (${i.status})`}>{i.time && `${i.time} `}{i.kind === 'Overdue task' ? '⚠ ' : ''}{i.title}</a>)}
            </div>
          ))}
        </div></div>
      )}</Loaded>
      <p className="muted" style={{ fontSize: 12 }}>Chips show: planned, approved, scheduled (with time) and published content; campaign starts and ends; tasks due (⚠ overdue). Hover for the status.</p>
    </>
  );
}

/* ---------------- Settings: approval delegation and templates ---------------- */

export function CommandCentreSettings() {
  const toast = useToast();
  const me = useMe();
  const s = useLoad(() => api.get<J>('/api/mcc/settings'), []);
  const t = useLoad(() => api.get<{ templates: J[] }>('/api/mcc/templates'), []);
  const [editS, setEditS] = useState(false), [editT, setEditT] = useState<J | 'new' | null>(null);
  return (
    <>
      <PageHead title="Command Centre settings" crumb="Marketing Command Centre" />
      <Loaded state={s}>{x => (
        <section className="card">
          <h3>Approval delegation {x.canEdit && <button className="btn sm ghost" style={{ float: 'right' }} onClick={() => setEditS(true)}>Change</button>}</h3>
          <DefList items={[
            ['Managers may approve campaigns', x.campaignLimitCents === null ? 'No: every campaign goes to the executive' : `Up to ${money(x.campaignLimitCents)} (routine only)`],
            ['Managers may give final approval to routine content', x.routineContent ? 'Yes' : 'No: all final approvals go to the executive'],
          ]} />
          <p className="muted" style={{ marginBottom: 0 }}>Never delegated: legal claims, new jurisdictions or anything in a legal jurisdiction, new brand identity, sensitive personal material, fundraising claims, new spend, and all compliance reviews. Nobody but the executive approves their own request.</p>
          {editS && <FormModal title="Approval delegation" onClose={() => setEditS(false)} initial={{ limit: x.campaignLimitCents === null ? '' : x.campaignLimitCents, routine: x.routineContent }}
            fields={[{ k: 'limit', l: 'Managers may approve routine campaigns up to (incl. tax)', t: 'money', nullable: true, help: 'Leave empty for no delegation.' }, { k: 'routine', l: 'Routine content', t: 'check', cl: 'Managers may give final approval to routine content' }]}
            onSubmit={async v => { await api.put('/api/mcc/settings', { campaignLimitCents: v.limit, routineContent: !!v.routine }); toast('Saved.'); s.reload(); }} />}
        </section>
      )}</Loaded>
      <Loaded state={t}>{({ templates }) => (
        <section className="card">
          <h3>Task templates {isEditor(me.data) && <button className="btn sm ghost" style={{ float: 'right' }} onClick={() => setEditT('new')}>New template</button>}</h3>
          <DataTable rows={templates} rowKey={r => r.id} no={r => r.number} empty="No templates." columns={[
            { label: 'Template', render: r => <><b>{r.name}</b>{!r.active && <> <Pill>Not in use</Pill></>}<div className="muted" style={{ fontSize: 12 }}>{r.description}</div></> },
            { label: 'Tasks', render: r => <ol style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>{r.items.map((i: J) => <li key={i.key}>{i.title} <span className="muted">(day {i.offsetDays}{i.dependsOn.length ? `, after ${i.dependsOn.join(', ')}` : ''}{i.required === false ? ', optional' : ''})</span></li>)}</ol> },
            { label: '', render: r => isEditor(me.data) ? <button className="btn sm ghost" onClick={() => setEditT(r)}>Edit</button> : null },
          ]} />
        </section>
      )}</Loaded>
      {editT && <TemplateEditor template={editT === 'new' ? undefined : editT} onClose={() => setEditT(null)} onDone={t.reload} />}
    </>
  );
}

/** One line per task: key | title | day offset | hours | waits on (keys, comma separated) | optional */
function TemplateEditor({ template, onClose, onDone }: { template?: J; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const lines = (template?.items ?? []).map((i: J) => [i.key, i.title, i.offsetDays, i.effortHours ?? '', (i.dependsOn ?? []).join(', '), i.required === false ? 'optional' : ''].join(' | ')).join('\n');
  return (
    <FormModal title={template ? `Edit ${template.name}` : 'New template'} onClose={onClose} initial={{ name: template?.name ?? '', description: template?.description ?? '', lines, active: template ? template.active : true }}
      fields={[{ k: 'name', l: 'Name', req: true }, { k: 'description', l: 'Description' }, { k: 'active', l: 'In use', t: 'check', cl: 'Offered when adding tasks to a campaign' },
        { k: 'lines', l: 'Tasks, one per line', t: 'textarea', rows: 12, req: true, help: 'key | task | day (from the campaign start) | hours | waits on (keys) | optional. Example: copy | Draft copy | 5 | 4 | brief' }]}
      onSubmit={async v => {
        const items = String(v.lines).split('\n').map(l => l.trim()).filter(Boolean).map((l, n) => {
          const [key, title, day, hours, deps, opt] = l.split('|').map(x => x.trim());
          if (!key || !title) throw new Error(`Line ${n + 1} needs a key and a task.`);
          if (day && !/^-?\d+$/.test(day)) throw new Error(`Line ${n + 1}: the day must be a whole number.`);
          return { key, title, offsetDays: Number(day || 0), effortHours: hours ? Number(hours) : null, dependsOn: deps ? deps.split(',').map(x => x.trim()).filter(Boolean) : [], required: opt?.toLowerCase() !== 'optional', criteria: (template?.items ?? []).find((i: J) => i.key === key)?.criteria ?? '' };
        });
        const body = { name: v.name, description: v.description ?? '', active: !!v.active, items };
        if (template) await api.put(`/api/mcc/templates/${template.id}`, { ...body, rev: template.rev }); else await api.post('/api/mcc/templates', body);
        toast('Template saved.'); onDone();
      }} />
  );
}

export const OPS_PAGES = ['my-work', 'campaigns', 'campaign', 'mc-production', 'mc-content', 'mc-calendar', 'approvals', 'mc-settings'];
