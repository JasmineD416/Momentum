import { useState, type ReactNode } from 'react';
import { linkSource } from '../../shared/mcc';
import { api } from '../api';
import { DeleteRecord } from '../DeleteRecord';
import { businessToday, fmtDate, fmtDateTime } from '../format';
import { href } from '../router';
import { Confirm, DataTable, DefList, Empty, FormModal, Loaded, Modal, PageHead, useLoad, useToast, type Field, type Values } from '../ui';
import { HistoryList, Stage, brandOptions, isEditor, people, plural, useBrands, useMe, type McMe } from './Operations';

/* Marketing Command Centre, Phase 4: objectives and results, analytics imports, SocialPilot reconciliation, integration incidents and
   scheduled automations. A result is shown only when it was recorded with its source and date; otherwise it reads "Unavailable". */

type J = Record<string, any>;
const crumb = 'Marketing Command Centre';
const unavailable = <span className="muted">Unavailable</span>;
const num = (v: unknown) => (v === '' || v === null || v === undefined ? null : Number(v));
const fmtNum = (n: number | null | undefined, unit = '') => (n == null ? null : `${n.toLocaleString('en-CA', { maximumFractionDigits: 2 })}${unit ? ` ${unit}` : ''}`);
const period = (a: string, b: string) => (a === b ? fmtDate(a) : `${fmtDate(a)} – ${fmtDate(b)}`);
const STAGE_FOR: Record<string, string> = { Draft: 'Draft', Proposed: 'Submitted', Approved: 'Approved', Returned: 'Returned', Retired: 'Archived' };

/** A result against its target, in words as well as colour. */
export function KpiCell({ k }: { k: J | null | undefined }) {
  if (!k) return <span className="muted">No approved target</span>;
  const pct = k.actual != null && k.target ? Math.round((k.actual / k.target) * 100) : null;
  return (
    <span style={{ fontSize: 13 }}>
      <b>{k.metric}</b>: {k.actual == null ? unavailable : fmtNum(k.actual, k.unit)} <span className="muted">of {fmtNum(k.target, k.unit) ?? 'no target'}</span>
      {pct != null && <span className="muted"> ({pct}%)</span>}
      {k.observedAt && <div className="muted" style={{ fontSize: 12 }}>{k.source}, read {fmtDate(String(k.observedAt).slice(0, 10))}</div>}
    </span>
  );
}

/* ---------------- Objectives ---------------- */

const objectiveFields = (me: McMe | undefined): Field[] => [
  { k: 'metric', l: 'Measure', req: true, help: 'For example: qualified inquiries, verified listings, email subscribers. Aggregate figures only; never client details.' },
  { k: 'definition', l: 'What counts', t: 'textarea', rows: 2, help: 'The definition, and the denominator for a rate.' },
  { k: 'unit', l: 'Unit', help: 'inquiries, %, CAD…' },
  { k: 'rollup', l: 'Result over the period', t: 'select', blank: false, o: [['Latest', 'The latest figure (followers, subscribers)'], ['Sum', 'Added up (inquiries, sales)']] },
  { k: 'baseline', l: 'Baseline', t: 'number', help: 'Leave blank if it hasn’t been measured.' }, { k: 'baselineDate', l: 'Baseline measured on', t: 'date' },
  { k: 'target', l: 'Target', t: 'number', help: 'Needs the executive’s approval before it counts.' },
  { k: 'periodStart', l: 'Period starts', t: 'date', req: true }, { k: 'periodEnd', l: 'Period ends', t: 'date', req: true },
  { k: 'ownerId', l: 'Owner', t: 'select', o: people(me), blank: 'None' }, { k: 'source', l: 'Data source', help: 'Where results come from: SocialPilot export, Google Analytics, KDP report…' },
  { k: 'notes', l: 'Notes', t: 'textarea', rows: 2 },
];
const objectivePayload = (v: Values, type: string, id: string) => ({
  entityType: type, entityId: id, metric: v.metric, definition: v.definition ?? '', unit: v.unit ?? '', rollup: v.rollup || 'Latest', baseline: num(v.baseline), baselineDate: v.baselineDate ?? '',
  target: num(v.target), periodStart: v.periodStart, periodEnd: v.periodEnd, ownerId: v.ownerId || null, source: v.source ?? '', notes: v.notes ?? '',
});

function ObjectivesTable({ rows, onOpen, showFor }: { rows: J[]; onOpen: (id: string) => void; showFor?: boolean }) {
  return (
    <DataTable rows={rows} rowKey={o => o.id} empty="No objectives yet." search={showFor ? { placeholder: 'Search objectives', text: o => `${o.metric} ${o.entity.label} ${o.source}` } : undefined} columns={[
      { label: 'Measure', render: o => <><button className="linkbtn" onClick={() => onOpen(o.id)}><b>{o.metric}</b></button>{o.unit && <span className="muted"> · {o.unit}</span>}</> },
      ...(showFor ? [{ label: 'For', render: (o: J) => <a href={href(o.entity.link)}>{o.entity.label}</a> }] : []),
      { label: 'Period', render: o => period(o.periodStart, o.periodEnd) },
      { label: 'Baseline', num: true, render: o => fmtNum(o.baseline) ?? <span className="muted">Not measured</span> },
      { label: 'Target', num: true, render: o => fmtNum(o.target) ?? <span className="muted">Not set</span> },
      { label: 'Result', num: true, render: o => <>{o.kpi.actual == null ? unavailable : fmtNum(o.kpi.actual)}{o.kpi.points > 0 && <div className="muted" style={{ fontSize: 12 }}>{o.rollup === 'Sum' ? `total of ${o.kpi.points}` : 'latest'}</div>}</> },
      { label: 'Status', render: o => <Stage s={STAGE_FOR[o.status] ?? o.status} /> },
      { label: 'Owner', render: o => o.ownerName ?? <span style={{ color: 'var(--warn)' }}>None</span> },
    ]} />
  );
}

/** Objectives on a brand or campaign page. */
export function ObjectivesPanel({ type, id }: { type: 'brand' | 'campaign'; id: string }) {
  const me = useMe();
  const toast = useToast();
  const d = useLoad(() => api.get<J>(`/api/mcc/objectives?type=${type}&id=${id}`), [type, id]);
  const [open, setOpen] = useState<string | null>(null), [adding, setAdding] = useState(false);
  return (
    <section className="card">
      <h3>Objectives and results {d.data?.canEdit && <button className="btn sm" style={{ float: 'right' }} onClick={() => setAdding(true)}>Add objective</button>}</h3>
      <Loaded state={d}>{x => <ObjectivesTable rows={x.objectives} onOpen={setOpen} />}</Loaded>
      <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>Results come only from figures recorded with their source and date (<a href={href('mc-analytics')}>Analytics</a>). A target counts once the executive approves it.</p>
      {adding && me.data && <FormModal title="Add an objective" fields={objectiveFields(me.data)} initial={{ rollup: 'Latest', periodStart: businessToday() }} onClose={() => setAdding(false)}
        onSubmit={async v => { await api.post('/api/mcc/objectives', objectivePayload(v, type, id)); toast('Objective added. Submit it for approval once the target is set.'); d.reload(); }} />}
      {open && <ObjectiveModal id={open} me={me.data} onClose={() => setOpen(null)} onChange={d.reload} />}
    </section>
  );
}

function ObjectiveModal({ id, me, onClose, onChange }: { id: string; me?: McMe; onClose: () => void; onChange: () => void }) {
  const toast = useToast();
  const d = useLoad(() => api.get<J>(`/api/mcc/objectives/${id}`), [id]);
  const [modal, setModal] = useState<'' | 'edit' | 'decide' | 'retire' | 'record'>('');
  const done = () => { d.reload(); onChange(); };
  const act = (a: string, body: J = {}) => api.post(`/api/mcc/objectives/${id}/${a}`, body).then(() => { toast('Saved.'); done(); }).catch(e => toast(e.message));
  const results = useLoad(() => (d.data ? api.get<J>(`/api/mcc/metrics?type=${d.data.objective.entityType}&id=${d.data.objective.entityId}`) : Promise.resolve({ metrics: [] })), [d.data?.objective.id]);
  return (
    <Modal title="Objective" onClose={onClose}>
      <Loaded state={d}>{({ objective: o, history, canEdit, isExecutive }) => (
        <>
          <h3 style={{ marginTop: 0 }}>{o.metric} <Stage s={STAGE_FOR[o.status] ?? o.status} /></h3>
          <DefList items={[
            ['For', <a href={href(o.entity.link)}>{o.entity.label}</a>], ['What counts', o.definition], ['Period', period(o.periodStart, o.periodEnd)],
            ['Baseline', o.baseline != null ? `${fmtNum(o.baseline, o.unit)}${o.baselineDate ? ` (measured ${fmtDate(o.baselineDate)})` : ''}` : 'Not measured'],
            ['Target', fmtNum(o.target, o.unit) ?? 'Not set'], ['Result', <KpiCell k={o.kpi} />], ['Result over the period', o.rollup === 'Sum' ? 'Added up' : 'The latest figure'],
            ['Owner', o.ownerName], ['Data source', o.source], ['Notes', o.notes],
            ['Decision', o.decidedAt ? `${o.status === 'Approved' ? 'Approved' : 'Returned'} by ${o.decidedByName}, ${fmtDateTime(o.decidedAt)}${o.decisionComment ? `: “${o.decisionComment}”` : ''}` : ''],
          ]} />
          <div className="mc-acts" style={{ margin: '10px 0' }}>
            {canEdit && ['Draft', 'Returned'].includes(o.status) && <button className="btn sm primary" onClick={() => act('submit')}>Submit target for approval</button>}
            {isExecutive && o.status === 'Proposed' && <button className="btn sm primary" onClick={() => setModal('decide')}>Approve or return</button>}
            {o.status !== 'Retired' && <button className="btn sm" onClick={() => setModal('record')}>Record a result</button>}
            {canEdit && o.status !== 'Retired' && <button className="btn sm ghost" onClick={() => setModal('edit')}>Edit</button>}
            {canEdit && o.status !== 'Retired' && <button className="btn sm ghost danger" onClick={() => setModal('retire')}>Retire</button>}
            <DeleteRecord type="mc-objective" id={o.id} onDone={() => { onClose(); onChange(); }} />
          </div>
          {o.status === 'Approved' && canEdit && <p className="muted" style={{ fontSize: 12 }}>Changing the measure, target, baseline or period sends it back for approval.</p>}
          <h4>Recorded results</h4>
          <Loaded state={results}>{r => {
            const mine = (r.metrics as J[]).filter(m => m.metric.toLowerCase() === o.metric.toLowerCase());
            return !mine.length ? <Empty>Nothing recorded yet.</Empty> : <ul className="mc-log">{mine.map(m => (
              <li key={m.id}><b>{fmtNum(m.value, m.unit)}</b> · {period(m.periodStart, m.periodEnd)} <span className="muted">· {m.source}, read {fmtDate(m.observedAt)}{m.fileName ? ` · imported from ${m.fileName}` : ''}</span></li>
            ))}</ul>;
          }}</Loaded>
          <h4>History</h4><HistoryList items={history} />
          {modal === 'edit' && <FormModal title={`Edit ${o.metric}`} fields={objectiveFields(me)} initial={{ ...o, ownerId: o.ownerId ?? '', baseline: o.baseline ?? '', target: o.target ?? '' }} onClose={() => setModal('')}
            onSubmit={async v => { const r = await api.put<J>(`/api/mcc/objectives/${id}`, { ...objectivePayload(v, o.entityType, o.entityId), rev: o.rev }); toast(r.reopened ? 'Saved. The target needs approval again.' : 'Saved.'); done(); }} />}
          {modal === 'decide' && <FormModal title={`Target: ${o.metric}`} onClose={() => setModal('')} initial={{ decision: 'Approved' }} submitLabel="Record decision"
            fields={[{ k: 'decision', l: 'Decision', t: 'select', blank: false, o: [['Approved', 'Approve'], ['Returned', 'Return for changes']] }, { k: 'comment', l: 'Comment', t: 'textarea', rows: 3, help: 'Required when returning.' }]}
            onSubmit={async v => { await api.post(`/api/mcc/objectives/${id}/decide`, v); toast('Decision recorded.'); done(); }} />}
          {modal === 'retire' && <FormModal title={`Retire ${o.metric}`} fields={[{ k: 'reason', l: 'Why', t: 'textarea', req: true, rows: 2 }]} submitLabel="Retire" onClose={() => setModal('')}
            onSubmit={async v => { await api.post(`/api/mcc/objectives/${id}/retire`, v); toast('Retired.'); done(); }} />}
          {modal === 'record' && <MetricForm entity={{ type: o.entityType, id: o.entityId, label: o.entity.label }} initial={{ metric: o.metric, unit: o.unit, source: o.source }} onClose={() => setModal('')} onDone={() => { results.reload(); done(); }} />}
        </>
      )}</Loaded>
    </Modal>
  );
}

/* ---------------- Recording results ---------------- */

type EntityRef = { type: string; id: string; label: string };
const metricFields: Field[] = [
  { k: 'metric', l: 'Measure', req: true }, { k: 'value', l: 'Value', t: 'number', req: true, help: 'Record only figures you have read from the source. Missing results stay blank, never zero.' },
  { k: 'unit', l: 'Unit' }, { k: 'periodStart', l: 'Period starts', t: 'date', req: true }, { k: 'periodEnd', l: 'Period ends', t: 'date', req: true, help: 'The same date as the start for a single day or a point-in-time count.' },
  { k: 'source', l: 'Source', req: true, help: 'SocialPilot, Google Analytics, KDP report, website form log…' }, { k: 'observedAt', l: 'Read on', t: 'date' }, { k: 'note', l: 'Note' },
];
function MetricForm({ entity, pick, initial = {}, onClose, onDone }: { entity?: EntityRef; pick?: Field[]; initial?: Values; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const t = businessToday();
  return <FormModal title={entity ? `Record a result: ${entity.label}` : 'Record a result'} fields={[...(pick ?? []), ...metricFields]} initial={{ periodStart: t, periodEnd: t, observedAt: t, ...initial }} onClose={onClose}
    onSubmit={async v => {
      const target = entity ?? (v.entityType === 'campaign' ? { type: 'campaign', id: v.campaignId } : { type: 'brand', id: v.brandId });
      if (!target.id) throw new Error(`Choose the ${v.entityType === 'campaign' ? 'campaign' : 'brand'}.`);
      await api.post('/api/mcc/metrics', { entityType: target.type, entityId: target.id, metric: v.metric, value: Number(v.value), unit: v.unit ?? '', periodStart: v.periodStart, periodEnd: v.periodEnd, source: v.source, observedAt: v.observedAt ?? '', note: v.note ?? '' });
      toast('Result recorded.'); onDone();
    }} />;
}

/* ---------------- Imports ---------------- */

type Plan = { committed: boolean; rows: number; toImport: number; fills: number; incidents: number; errors: L[]; duplicates: L[]; conflicts: L[]; notes: L[]; preview: L[]; ignoredColumns: string[]; conflictsOpened?: number };
type L = { line: number; message: string };
type Setup = { headers: string[]; fields: { k: string; l: string; req: boolean; fixed: boolean }[]; suggested: { cols: Record<string, string>; fixed: Record<string, string> }; rows: number };
const IMPORT_HELP: Record<string, ReactNode> = {
  metrics: <>An export from an analytics tool, with one result per row: the <b>brand</b> (write a sub-brand as “Parent &gt; Child”) or <b>campaign</b>, the measure, the value, the date or period and the source.
    Choose which column holds what; anything the file doesn’t have (the source, say) can be typed once for every row. Rows without a value are left out, never recorded as zero.</>,
  socialpilot: <>A post export from SocialPilot. Each post is matched to a deliverable by its <b>post ID</b> (already recorded in Momentum), the <b>Momentum ID</b> column if you added one, or its public link.
    Blank fields in Momentum are filled; where Momentum and SocialPilot disagree, nothing is overwritten and the difference is listed for review. Failed posts open an incident. Nothing is published or created from the file.</>,
};

export function ImportWizard({ kind, onDone }: { kind: 'metrics' | 'socialpilot'; onDone: () => void }) {
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null), [setup, setSetup] = useState<Setup | null>(null);
  const [map, setMap] = useState<{ cols: Record<string, string>; fixed: Record<string, string> }>({ cols: {}, fixed: {} });
  const [plan, setPlan] = useState<Plan | null>(null), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const url = (commit: boolean, withMap = true) => `/api/mcc/imports/${kind}?name=${encodeURIComponent(file?.name ?? '')}${withMap ? `&mapping=${encodeURIComponent(JSON.stringify(map))}` : ''}${commit ? '&commit=1' : ''}`;
  const run = async (fn: () => Promise<void>) => { setBusy(true); setErr(''); try { await fn(); } catch (e) { setErr((e as Error).message); } setBusy(false); };
  const choose = (f: File) => { setFile(f); setPlan(null); setSetup(null); run(async () => {
    const s = await api.upload<Setup>(`/api/mcc/imports/${kind}?name=${encodeURIComponent(f.name)}`, f);
    setSetup(s); setMap({ cols: { ...s.suggested.cols }, fixed: { ...s.suggested.fixed } });
  }); };
  const check = () => run(async () => setPlan(await api.upload<Plan>(url(false), file!)));
  const commit = () => run(async () => {
    const r = await api.upload<Plan>(url(true), file!);
    toast(kind === 'metrics' ? `${plural(r.toImport, 'result')} imported${r.conflictsOpened ? `; ${plural(r.conflictsOpened, 'conflict')} to review` : ''}.` : `Reconciled: ${plural(r.fills, 'blank')} filled, ${plural(r.conflictsOpened ?? 0, 'conflict')} to review, ${plural(r.incidents, 'incident')}.`);
    setFile(null); setSetup(null); setPlan(null); onDone();
  });
  const list = (items: L[]) => <ul>{items.map((d, i) => <li key={i}>Row {d.line}: {d.message}</li>)}</ul>;
  const canCommit = plan && (plan.toImport > 0 || plan.conflicts.length > 0 || plan.incidents > 0);
  return (
    <div>
      <p className="muted" style={{ marginTop: 0, fontSize: 14 }}>{IMPORT_HELP[kind]} Excel (.xlsx) or CSV. The file is checked first; nothing is saved until you import, and every import can be undone. Password or token columns are never read.</p>
      <label className="sr" htmlFor={`imp-${kind}`}>File to import</label>
      <input id={`imp-${kind}`} type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={e => e.target.files?.[0] && choose(e.target.files[0])} />
      {busy && <p className="muted" role="status">Working…</p>}
      {setup && <fieldset style={{ marginTop: 12, border: '1px solid var(--line)', borderRadius: 8, padding: 12 }}>
        <legend>Which column holds what ({plural(setup.rows, 'row')})</legend>
        <div className="mc-map" style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, max-content) 1fr', gap: '6px 12px', alignItems: 'center' }}>
          {setup.fields.map(f => <MapRow key={f.k} f={f} headers={setup.headers} map={map} setMap={m => { setMap(m); setPlan(null); }} />)}
        </div>
        <p style={{ marginBottom: 0 }}><button className="btn" disabled={busy} onClick={check}>Check the file</button></p>
      </fieldset>}
      {plan && <div style={{ marginTop: 12 }} aria-live="polite">
        <p style={{ margin: '0 0 6px' }}>{plural(plan.rows, 'row')} read: {kind === 'metrics' ? <><b>{plan.toImport}</b> to add</> : <><b>{plan.fills}</b> blank fields to fill on {plural(plan.toImport, 'deliverable')}</>},
          {' '}{plan.conflicts.length} disagreeing, {plan.duplicates.length} already recorded, {plan.errors.length} with errors{kind === 'socialpilot' ? `, ${plural(plan.incidents, 'failed post')}` : ''}.</p>
        {plan.preview.length > 0 && <details open><summary>{kind === 'metrics' ? 'Results to add' : 'Matched posts'} ({plan.preview.length})</summary>{list(plan.preview)}</details>}
        {plan.conflicts.length > 0 && <details open><summary style={{ color: 'var(--warn)' }}>Disagree with Momentum: listed for review, not overwritten ({plan.conflicts.length})</summary>{list(plan.conflicts)}</details>}
        {plan.notes.length > 0 && <details open><summary>To check ({plan.notes.length})</summary>{list(plan.notes)}</details>}
        {plan.duplicates.length > 0 && <details><summary>Already recorded, skipped ({plan.duplicates.length})</summary>{list(plan.duplicates)}</details>}
        {plan.errors.length > 0 && <details open><summary style={{ color: 'var(--bad)' }}>Can’t be imported ({plan.errors.length})</summary>{list(plan.errors)}</details>}
        {plan.ignoredColumns.length > 0 && <p className="note">Columns not read: {plan.ignoredColumns.join(', ')}.</p>}
        <p style={{ marginBottom: 0 }}><button className="btn primary" disabled={busy || !canCommit} onClick={commit}>{kind === 'metrics' ? `Import ${plural(plan.toImport, 'result')}` : 'Reconcile'}</button></p>
      </div>}
      {err && <p className="err" role="alert">{err}</p>}
    </div>
  );
}

function MapRow({ f, headers, map, setMap }: { f: Setup['fields'][number]; headers: string[]; map: { cols: Record<string, string>; fixed: Record<string, string> }; setMap: (m: typeof map) => void }) {
  const id = `map-${f.k}`;
  return (
    <>
      <label htmlFor={id}>{f.l}{f.req && <span className="req" aria-hidden="true"> *</span>}</label>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <select id={id} value={map.cols[f.k] ?? ''} onChange={e => setMap({ cols: { ...map.cols, [f.k]: e.target.value }, fixed: map.fixed })}>
          <option value="">{f.fixed ? '— not in the file —' : '— not used —'}</option>{headers.map(h => <option key={h} value={h}>{h}</option>)}
        </select>
        {f.fixed && !map.cols[f.k] && <input aria-label={`${f.l} for every row`} placeholder={f.k.startsWith('period') || f.k === 'observedAt' ? 'YYYY-MM-DD for every row' : 'or the same for every row'}
          value={map.fixed[f.k] ?? ''} onChange={e => setMap({ cols: map.cols, fixed: { ...map.fixed, [f.k]: e.target.value } })} />}
      </div>
    </>
  );
}

function ImportHistory({ kind, refresh }: { kind: 'metrics' | 'socialpilot'; refresh: number }) {
  const toast = useToast();
  const d = useLoad(() => api.get<{ imports: J[] }>(`/api/mcc/imports/${kind}`), [kind, refresh]);
  const [undo, setUndo] = useState<J | null>(null);
  return (
    <Loaded state={d}>{({ imports }) => (
      <>
        <DataTable rows={imports} rowKey={i => i.id} empty="No imports yet." columns={[
          { label: 'Imported', render: i => <>{fmtDateTime(i.createdAt)}<div className="muted" style={{ fontSize: 12 }}>{i.createdByName}</div></> },
          { label: 'File', render: i => i.fileName || '—' },
          { label: 'Rows', num: true, render: i => i.rowsRead },
          { label: kind === 'metrics' ? 'Added' : 'Filled', num: true, render: i => (kind === 'metrics' ? i.createdCount : i.linkedCount) },
          { label: 'Conflicts', num: true, render: i => i.conflictCount }, { label: 'Skipped', num: true, render: i => i.skippedCount },
          { label: '', render: i => i.undoneAt ? <span className="muted" style={{ fontSize: 12 }}>Undone {fmtDate(i.undoneAt.slice(0, 10))} by {i.undoneByName}</span> : <button className="btn sm ghost" onClick={() => setUndo(i)}>Undo</button> },
        ]} />
        {undo && <Confirm title="Undo this import?" label="Undo import" onClose={() => setUndo(null)}
          text={kind === 'metrics' ? `The ${plural(undo.createdCount, 'result')} it added will be removed. Conflicts it raised are closed.` : 'Blank fields it filled are cleared again (unless someone has changed them since). Conflicts it raised are closed; incidents stay open until resolved.'}
          onConfirm={async () => { const r = await api.post<J>(`/api/mcc/imports/${kind}/${undo.id}/undo`); toast(`Undone${r.removed ? `: ${plural(r.removed, 'result')} removed` : ''}.`); d.reload(); }} />}
      </>
    )}</Loaded>
  );
}

/* ---------------- Analytics page ---------------- */

export function AnalyticsPage() {
  const me = useMe(), brands = useBrands();
  const [tab, setTab] = useState<'objectives' | 'results' | 'import'>('objectives');
  const objectives = useLoad(() => api.get<J>('/api/mcc/objectives'), []);
  const metrics = useLoad(() => api.get<J>('/api/mcc/metrics'), []);
  const campaigns = useLoad(() => api.get<{ campaigns: J[] }>('/api/mcc/campaigns'), []);
  const [open, setOpen] = useState<string | null>(null), [modal, setModal] = useState<'' | 'objective' | 'metric'>(''), [del, setDel] = useState<J | null>(null), [refresh, setRefresh] = useState(0);
  const toast = useToast();
  const editor = isEditor(me.data);
  const brandOpts = brandOptions(brands.data?.brands ?? []);
  const campOpts = (campaigns.data?.campaigns ?? []).filter(c => c.stage !== 'Archived').map(c => [c.id, c.name] as [string, string]);
  const pick: Field[] = [
    { k: 'entityType', l: 'For', t: 'select', blank: false, o: [['brand', 'A brand'], ['campaign', 'A campaign']] },
    { k: 'brandId', l: 'Brand', t: 'select', o: brandOpts, blank: 'Choose…', when: v => v.entityType !== 'campaign' },
    { k: 'campaignId', l: 'Campaign', t: 'select', o: campOpts, blank: 'Choose…', when: v => v.entityType === 'campaign' },
  ];
  const tabs: [typeof tab, string][] = [['objectives', 'Objectives'], ['results', 'Recorded results'], ...(editor ? [['import', 'Import results'] as [typeof tab, string]] : [])];
  return (
    <>
      <PageHead title="Analytics and results" crumb={crumb} sub="Objectives with approved targets, and results recorded with their source and date. Missing results are shown as unavailable, never zero."
        actions={<>
          {editor && <button className="btn" onClick={() => setModal('objective')}>Add objective</button>}
          <button className="btn primary" onClick={() => setModal('metric')}>Record a result</button>
        </>} />
      <div className="tabs" role="tablist">{tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}</div>
      {tab === 'objectives' && <section className="card"><Loaded state={objectives}>{x => <ObjectivesTable rows={x.objectives} onOpen={setOpen} showFor />}</Loaded></section>}
      {tab === 'results' && <section className="card"><Loaded state={metrics}>{x => (
        <DataTable<J> rows={x.metrics} rowKey={m => m.id} empty="No results recorded yet." search={{ placeholder: 'Search results', text: m => `${m.metric} ${m.entity.label} ${m.source}` }} columns={[
          { label: 'Measure', render: m => <b>{m.metric}</b> }, { label: 'For', render: m => <a href={href(m.entity.link)}>{m.entity.label}</a> },
          { label: 'Value', num: true, render: m => fmtNum(m.value, m.unit) }, { label: 'Period', render: m => period(m.periodStart, m.periodEnd) },
          { label: 'Source', render: m => <>{m.source}<div className="muted" style={{ fontSize: 12 }}>read {fmtDate(m.observedAt)}{m.fileName ? ` · ${m.fileName}` : ` · ${m.createdByName ?? ''}`}</div></> },
          ...(x.canEdit ? [{ label: '', render: (m: J) => <button className="btn sm ghost danger" aria-label={`Remove ${m.metric} for ${m.entity.label}`} onClick={() => setDel(m)}>Remove</button> }] : []),
        ]} />
      )}</Loaded></section>}
      {tab === 'import' && editor && <>
        <section className="card"><h3>Import results</h3><ImportWizard kind="metrics" onDone={() => { metrics.reload(); objectives.reload(); setRefresh(n => n + 1); }} /></section>
        <section className="card"><h3>Earlier imports</h3><ImportHistory kind="metrics" refresh={refresh} /></section>
      </>}
      {open && <ObjectiveModal id={open} me={me.data} onClose={() => setOpen(null)} onChange={objectives.reload} />}
      {modal === 'objective' && me.data && <FormModal title="Add an objective" fields={[...pick, ...objectiveFields(me.data)]} initial={{ entityType: 'brand', rollup: 'Latest', periodStart: businessToday() }} onClose={() => setModal('')}
        onSubmit={async v => {
          const id = v.entityType === 'campaign' ? v.campaignId : v.brandId;
          if (!id) throw new Error(`Choose the ${v.entityType === 'campaign' ? 'campaign' : 'brand'}.`);
          await api.post('/api/mcc/objectives', objectivePayload(v, v.entityType, id)); toast('Objective added. Submit it for approval once the target is set.'); objectives.reload();
        }} />}
      {modal === 'metric' && <MetricForm pick={pick} initial={{ entityType: 'brand' }} onClose={() => setModal('')} onDone={() => { metrics.reload(); objectives.reload(); }} />}
      {del && <Confirm title="Remove this result?" label="Remove" onClose={() => setDel(null)} text={`${del.metric} = ${fmtNum(del.value, del.unit)} for ${del.entity.label} (${period(del.periodStart, del.periodEnd)}, ${del.source}). The removal is kept in the history.`}
        onConfirm={async () => { await api.del(`/api/mcc/metrics/${del.id}`); toast('Removed.'); metrics.reload(); objectives.reload(); }} />}
    </>
  );
}

/* ---------------- Integrations page ---------------- */

export function IntegrationsPage() {
  const toast = useToast();
  const me = useMe();
  const d = useLoad(() => api.get<J>('/api/mcc/integrations'), []);
  const [showAll, setShowAll] = useState(false), [refresh, setRefresh] = useState(0);
  const conflicts = useLoad(() => api.get<{ conflicts: J[] }>(`/api/mcc/conflicts${showAll ? '?status=all' : ''}`), [showAll, refresh]);
  const incidents = useLoad(() => api.get<{ incidents: J[] }>(`/api/mcc/incidents${showAll ? '?status=all' : ''}`), [showAll, refresh]);
  const autos = useLoad(() => api.get<J>('/api/mcc/automations'), [refresh]);
  const [modal, setModal] = useState<'' | 'settings'>(''), [resolve, setResolve] = useState<J | null>(null), [assign, setAssign] = useState<J | null>(null), [settle, setSettle] = useState<{ x: J; use: string } | null>(null);
  const reload = () => { d.reload(); setRefresh(n => n + 1); };
  const runNow = (k: string) => api.post<J>(`/api/mcc/automations/${k}/run`).then(r => { toast(`${r.status}: ${r.detail}`); reload(); }).catch(e => toast(e.message));
  const toggle = (k: string, enabled: boolean) => api.put(`/api/mcc/automations/${k}`, { enabled }).then(() => { toast(enabled ? 'Turned on.' : 'Turned off.'); reload(); }).catch(e => toast(e.message));
  return (
    <>
      <PageHead title="Integrations and automations" crumb={crumb} sub="SocialPilot reconciliation, conflicts and incidents to settle, and the scheduled automations. Momentum never stores passwords or API tokens." />
      <Loaded state={d}>{x => (
        <>
          <section className="card">
            <h3>SocialPilot {x.isExecutive && <button className="btn sm ghost" style={{ float: 'right' }} onClick={() => setModal('settings')}>Edit</button>}</h3>
            <div className="infobox">SocialPilot remains where posts are scheduled and published. Momentum isn’t connected to its API: {x.socialpilot.apiAccess === 'Not confirmed'
              ? 'API access on the firm’s plan hasn’t been confirmed yet (SocialPilot documents its API for higher-tier plans).'
              : x.socialpilot.apiAccess === 'Not available on our plan' ? 'the firm’s plan doesn’t include API access.' : 'access is confirmed but not set up.'}
              {' '}Until then, record each post’s SocialPilot ID or link when scheduling, and reconcile with a post export below.</div>
            <DefList items={[
              ['API access', x.socialpilot.apiAccess], ['Plan', x.socialpilot.plan], ['Checked on', x.socialpilot.checkedOn && fmtDate(x.socialpilot.checkedOn)], ['Notes', x.socialpilot.notes],
              ['Channels', Object.entries(x.channels as Record<string, number>).map(([k, n]) => `${n} ${k.toLowerCase()}`).join(' · ') || 'None recorded'],
              ['Last reconciled', x.lastImport ? `${fmtDateTime(x.lastImport.createdAt)}${x.lastImport.fileName ? ` (${x.lastImport.fileName})` : ''}` : 'Never'],
              ['Scheduled without a post ID', x.scheduledWithoutPostId ? <span style={{ color: 'var(--warn)' }}>{plural(x.scheduledWithoutPostId, 'deliverable')}</span> : 'None'],
            ]} />
            <h4>Reconcile a SocialPilot export</h4>
            <ImportWizard kind="socialpilot" onDone={reload} />
            <details style={{ marginTop: 10 }}><summary>Earlier reconciliations</summary><ImportHistory kind="socialpilot" refresh={refresh} /></details>
          </section>
          <section className="card">
            <h3>Canva and other links</h3>
            <p style={{ marginTop: 0, fontSize: 14 }}>Approved Canva designs are linked from the <a href={href('mc-assets')}>asset library</a> and from each deliverable’s versions; links are labelled by where they open (Canva, Box, Google Drive, KDP). Canva and KDP are checked by hand until a supported connection is confirmed.</p>
          </section>
        </>
      )}</Loaded>
      <div className="toolbar"><label className="chk"><input type="checkbox" checked={showAll} onChange={e => setShowAll(e.target.checked)} /> Show settled conflicts and resolved incidents</label></div>
      <section className="card"><h3>Conflicts to review</h3>
        <Loaded state={conflicts}>{({ conflicts: rows }) => (
          <DataTable rows={rows} rowKey={r => r.id} empty="Nothing disagrees." columns={[
            { label: 'Record', render: r => <><a href={href(r.link)}>{r.label}</a><div className="muted" style={{ fontSize: 12 }}>{r.source} · {r.fileName || r.externalRef}</div></> },
            { label: 'Field', render: r => String(r.field).replace('_', ' ') },
            { label: 'Momentum', render: r => <code>{r.momentumValue || '—'}</code> }, { label: 'Import', render: r => <code>{r.externalValue || '—'}</code> },
            { label: '', render: r => r.status === 'Open' ? <div className="mc-acts">
              <button className="btn sm" onClick={() => setSettle({ x: r, use: 'external' })}>Use import</button>
              <button className="btn sm ghost" onClick={() => setSettle({ x: r, use: 'momentum' })}>Keep Momentum</button></div>
              : <span className="muted" style={{ fontSize: 12 }}>{r.status} · {r.resolvedByName ?? ''}{r.note ? ` · ${r.note}` : ''}</span> },
          ]} />
        )}</Loaded>
      </section>
      <section className="card"><h3>Incidents</h3>
        <Loaded state={incidents}>{({ incidents: rows }) => (
          <DataTable rows={rows} rowKey={r => r.id} empty="No open incidents." columns={[
            { label: 'Incident', render: r => <>{r.link ? <a href={href(r.link)}><b>{r.title}</b></a> : <b>{r.title}</b>}<div className="muted" style={{ fontSize: 12 }}>{r.source}</div></> },
            { label: 'Last error', render: r => <span style={{ fontSize: 13 }}>{r.lastError}</span> },
            { label: 'Seen', num: true, render: r => `${r.retryCount + 1}×` },
            { label: 'Since', render: r => <>{fmtDateTime(r.firstAt)}{r.retryCount > 0 && <div className="muted" style={{ fontSize: 12 }}>last {fmtDateTime(r.lastAt)}</div>}</> },
            { label: 'Owner', render: r => r.ownerName ?? <span style={{ color: 'var(--warn)' }}>Not assigned</span> },
            { label: '', render: r => r.status === 'Open' ? <div className="mc-acts"><button className="btn sm ghost" onClick={() => setAssign(r)}>Assign</button><button className="btn sm" onClick={() => setResolve(r)}>Resolve</button><DeleteRecord type="mc-incident" id={r.id} onDone={reload} /></div>
              : <><span className="muted" style={{ fontSize: 12 }}>Resolved by {r.resolvedByName ?? 'the next run'}: {r.resolution}</span> <DeleteRecord type="mc-incident" id={r.id} onDone={reload} /></> },
          ]} />
        )}</Loaded>
      </section>
      <section className="card"><h3>Automations</h3>
        <Loaded state={autos}>{({ automations, canManage }) => (
          <>
            {!canManage && <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>Only the marketing executive or an administrator can turn automations on or off.</p>}
            <ul className="mc-log">{automations.map((a: J) => (
              <li key={a.key}>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                  <b>{a.name}</b> <Stage s={a.enabled ? 'Active' : 'Paused'} /><span className="sr">{a.enabled ? 'on' : 'off'}</span>
                  {canManage && <><button className="btn sm ghost" onClick={() => toggle(a.key, !a.enabled)}>{a.enabled ? 'Turn off' : 'Turn on'}</button>
                    <button className="btn sm ghost" onClick={() => runNow(a.key)}>Run now (test)</button></>}
                </div>
                <div style={{ fontSize: 13 }}>{a.description}</div>
                {a.runs.length > 0 && <details><summary className="muted" style={{ fontSize: 12 }}>Recent runs</summary><ul style={{ fontSize: 13 }}>{a.runs.map((r: J) => (
                  <li key={r.id}>{fmtDateTime(r.startedAt)} · <b>{r.status}</b> · {r.detail} <span className="muted">· {r.runByName ? `run by ${r.runByName}` : 'scheduled'}</span></li>
                ))}</ul></details>}
              </li>
            ))}</ul>
            <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>Automations create tasks and drafts only. Nothing is published and no spend is approved automatically. A failed run opens an incident above.</p>
          </>
        )}</Loaded>
      </section>
      {modal === 'settings' && d.data && <FormModal title="SocialPilot" onClose={() => setModal('')} initial={d.data.socialpilot}
        intro={<div className="warnbox">Never enter API keys, tokens or passwords here. They belong in the password manager.</div>}
        fields={[{ k: 'apiAccess', l: 'API access', t: 'select', blank: false, o: d.data.accessOptions }, { k: 'plan', l: 'Subscription plan' }, { k: 'checkedOn', l: 'Checked on', t: 'date' },
          { k: 'notes', l: 'Notes', t: 'textarea', rows: 3, help: 'Who checked, what SocialPilot confirmed, which endpoints are allowed.' }]}
        onSubmit={async v => { await api.put('/api/mcc/integrations/socialpilot', { apiAccess: v.apiAccess, plan: v.plan ?? '', notes: v.notes ?? '', checkedOn: v.checkedOn ?? '' }); toast('Saved.'); d.reload(); }} />}
      {settle && <FormModal title={settle.use === 'external' ? 'Use the imported value' : 'Keep Momentum’s value'} onClose={() => setSettle(null)} submitLabel="Settle"
        intro={<p style={{ marginTop: 0 }}>{settle.x.label}: {String(settle.x.field).replace('_', ' ')} <code>{settle.x.momentumValue || '—'}</code> in Momentum, <code>{settle.x.externalValue || '—'}</code> in the import.
          {settle.use === 'external' ? ' Momentum will be updated, and the change recorded in its history.' : ' Momentum stays as it is.'}</p>}
        fields={[{ k: 'note', l: 'Note', help: 'Why, for the record.' }]}
        onSubmit={async v => { await api.post(`/api/mcc/conflicts/${settle.x.id}/resolve`, { use: settle.use, note: v.note ?? '' }); toast('Settled.'); reload(); }} />}
      {resolve && <FormModal title={`Resolve: ${resolve.title}`} onClose={() => setResolve(null)} submitLabel="Resolve" fields={[{ k: 'resolution', l: 'What was done', t: 'textarea', req: true, rows: 3 }]}
        onSubmit={async v => { await api.post(`/api/mcc/incidents/${resolve.id}/resolve`, v); toast('Resolved.'); reload(); }} />}
      {assign && <FormModal title={`Assign: ${assign.title}`} onClose={() => setAssign(null)} initial={{ ownerId: assign.ownerId ?? '' }} fields={[{ k: 'ownerId', l: 'Owner', t: 'select', o: people(me.data), blank: 'Nobody' }]}
        onSubmit={async v => { await api.post(`/api/mcc/incidents/${assign.id}/assign`, { ownerId: v.ownerId || null }); toast('Assigned.'); reload(); }} />}
    </>
  );
}

/** "Open in Canva ↗" and similar, so a link says where it goes. */
export function SourceLink({ url }: { url: string }) {
  return <a href={url} target="_blank" rel="noopener noreferrer">Open{linkSource(url) ? ` in ${linkSource(url)}` : ''} ↗</a>;
}
