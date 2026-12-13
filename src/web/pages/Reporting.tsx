import { useEffect, useState, type ReactNode } from 'react';
import { ASSET_TYPES, LAUNCH_ITEMS, SPECIALIST_KINDS, specialistKind, type SpecialistKind } from '../../shared/mcc';
import { api } from '../api';
import { DeleteRecord } from '../DeleteRecord';
import { businessToday, fmtDate, fmtDateTime, money } from '../format';
import { go, href } from '../router';
import { DataTable, DefList, Empty, FormModal, Loaded, Modal, PageHead, Pill, useLoad, useToast, type Field } from '../ui';
import { KpiCell, ObjectivesPanel, SourceLink } from './Analytics';
import { HistoryList, Stage, brandOptions, isEditor, people, plural, useBrands, useMe, type McMe } from './Operations';

/* Marketing Command Centre, Phase 3: executive dashboard, brand launch tracker, asset library, specialist trackers, team workload,
   budget and spend, monthly reports, and the work summary on each brand page. */

type J = Record<string, any>;
type Item = { title: string; detail: string; link: string };
const crumb = 'Marketing Command Centre';
/** Amounts per currency, never added across currencies. */
const monies = (m?: Record<string, number>, empty = 'None recorded') => {
  const e = Object.entries(m ?? {}).filter(([, n]) => n);
  return e.length ? e.map(([k, n]) => money(n, k)).join(' · ') : empty;
};
const unavailable = <span className="muted">Unavailable</span>;

/* ---------------- Drill-down ---------------- */

function ItemsModal({ title, items, onClose }: { title: string; items: Item[]; onClose: () => void }) {
  return (
    <Modal title={`${title} (${items.length})`} onClose={onClose}>
      {!items.length ? <Empty>Nothing here.</Empty> : <ul className="mc-log">{items.map((i, n) => <li key={n}><a href={href(i.link)} onClick={onClose}>{i.title}</a> <span className="muted">· {i.detail}</span></li>)}</ul>}
    </Modal>
  );
}

/* ---------------- Executive dashboard ---------------- */

export function ExecutiveDashboard() {
  const me = useMe(), brands = useBrands();
  const key = `mc-dash:${me.data?.id ?? ''}`;
  const [f, setF] = useState<{ brand: string; owner: string }>({ brand: '', owner: '' });
  useEffect(() => { if (me.data) { try { setF({ brand: '', owner: '', ...JSON.parse(localStorage.getItem(key) || '{}') }); } catch { /* ignore */ } } }, [me.data?.id]);
  const save = (v: typeof f) => { setF(v); try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* ignore */ } };
  const q = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
  const d = useLoad(() => api.get<J>(`/api/mcc/dashboard${q ? `?${q}` : ''}`), [q]);
  const [drill, setDrill] = useState<{ title: string; items: Item[] } | null>(null);
  const tile = (k: string, label: string, items: Item[], extra?: ReactNode, bad = false) => (
    <button key={k} className="tile tracker-tile" style={{ textAlign: 'left', cursor: 'pointer' }} onClick={() => setDrill({ title: label, items })}>
      <div className="k">{label}</div><div className="v" style={bad && items.length ? { color: 'var(--bad)' } : undefined}>{items.length}</div>{extra}
    </button>
  );
  return (
    <>
      <PageHead title="Executive dashboard" crumb={crumb} sub="Portfolio health, exceptions, approvals and results. Every number opens the records behind it."
        actions={<select aria-label="Quick create" className="btn" value="" onChange={e => e.target.value && go(e.target.value)}>
          <option value="">Create…</option><option value="campaigns">Campaign</option><option value="mc-production">Content brief</option><option value="my-work">Task</option>
          <option value="mc-brands">Brand</option><option value="mc-channels">Channel</option><option value="mc-assets">Asset</option></select>} />
      <div className="toolbar">
        <select aria-label="Brand" value={f.brand} onChange={e => save({ ...f, brand: e.target.value })}><option value="">All brands</option>{brandOptions(brands.data?.brands ?? [], () => true).map(([id, p]) => <option key={id} value={id}>{p}</option>)}</select>
        <select aria-label="Owner" value={f.owner} onChange={e => save({ ...f, owner: e.target.value })}><option value="">Everyone</option>{people(me.data).map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select>
        {(f.brand || f.owner) && <button className="btn sm ghost" onClick={() => save({ brand: '', owner: '' })}>Reset</button>}
        {d.data && <span className="muted" style={{ fontSize: 12 }}>Refreshed {fmtDateTime(d.data.refreshedAt)} · <button className="linkbtn" onClick={d.reload}>refresh</button></span>}
      </div>
      <Loaded state={d}>{x => (
        <>
          <div className="tiles">
            {tile('a', 'Active campaigns', x.tiles.active)}
            {tile('o', 'Overdue tasks', x.tiles.overdue, null, true)}
            {tile('p', 'Approvals awaiting you', x.tiles.approvals)}
            {tile('l', 'Launches in the next 30 days', x.tiles.launches)}
            {tile('s', 'Scheduled in the next 7 days', x.tiles.scheduled)}
            <button className="tile tracker-tile" style={{ textAlign: 'left', cursor: 'pointer' }} onClick={() => setDrill({ title: 'Approved campaign budgets', items: x.tiles.spend.campaigns })}>
              <div className="k">Spend against approved budget</div>
              <div style={{ fontSize: 14, marginTop: 4 }}>{Object.keys(x.tiles.spend.approved).length ? Object.keys({ ...x.tiles.spend.approved, ...x.tiles.spend.actual }).map(cur => (
                <div key={cur}><b>{money(x.tiles.spend.actual[cur] ?? 0, cur)}</b> <span className="muted">of {x.tiles.spend.approved[cur] != null ? money(x.tiles.spend.approved[cur], cur) : 'no approved budget'}</span></div>
              )) : <span className="muted">No approved budgets</span>}</div>
            </button>
          </div>
          <section className="card"><h3>Brand health</h3>
            <DataTable empty="Nothing to show." rows={x.brands} rowKey={(r: J) => r.id} columns={[
              { label: 'Brand', render: (r: J) => <><a href={href(`mc-brand/${r.id}`)}><b>{r.name}</b></a><div className="muted" style={{ fontSize: 12 }}>{r.status}</div></> },
              { label: 'Health', render: (r: J) => <><Stage s={r.health.level} />{r.health.reasons.slice(0, 2).map((h: J, i: number) => <div key={i} style={{ fontSize: 12 }}>{h.reason}</div>)}</> },
              { label: 'Owner', render: (r: J) => r.owner ?? <span style={{ color: 'var(--warn)' }}>None</span> },
              { label: 'Objective', render: (r: J) => r.objective ? <span style={{ fontSize: 13 }}>{r.objective}</span> : <span className="muted">Not set</span> },
              { label: 'Next milestone', render: (r: J) => r.nextMilestone ? <a href={href(r.nextMilestone.link)}>{fmtDate(r.nextMilestone.date)}: {r.nextMilestone.title}</a> : <span className="muted">None scheduled</span> },
              { label: 'Last verified activity', render: (r: J) => r.lastVerified ? fmtDate(r.lastVerified.slice(0, 10)) : <span className="muted">None</span> },
              { label: 'Overdue', num: true, render: (r: J) => r.overdue },
              { label: 'KPI vs target', render: (r: J) => <KpiCell k={r.kpi} /> },
            ]} />
            <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>KPI: the brand’s approved objective for now, against results recorded with their source and date (<a href={href('mc-analytics')}>Analytics</a>); without them it shows as unavailable, never as zero. Health: red for a critical blocker, missed launch or overdue critical task; amber for other overdue work, failures, a missing owner or no verified activity in 30 days; grey before launch or without enough data.</p>
          </section>
          <div className="cols2">
            <section className="card"><h3>Exceptions ({x.exceptions.length})</h3>
              {!x.exceptions.length ? <Empty>No exceptions.</Empty> : <ul className="mc-log">{x.exceptions.map((e: J, i: number) => (
                <li key={i}><Stage s={e.level} /> <a href={href(e.link)}>{e.reason}</a><div className="muted" style={{ fontSize: 12 }}>{e.brand} · owner {e.owner || 'not set'} · next: {e.next || '—'}</div></li>
              ))}</ul>}
            </section>
            <section className="card"><h3>Next 7 days</h3>
              {!x.calendar.length ? <Empty>Nothing scheduled or due.</Empty> : <ul className="mc-log">{x.calendar.map((e: J, i: number) => <li key={i}><b>{fmtDate(e.date)}</b> <a href={href(e.link)}>{e.title}</a></li>)}</ul>}
              <p style={{ marginBottom: 0 }}><a href={href('mc-calendar')}>Content calendar →</a></p>
            </section>
          </div>
          <div className="cols2">
            <section className="card"><h3>Campaign pipeline</h3>
              <div className="mc-acts">{x.pipeline.map((p: J) => <button key={p.stage} className="btn sm ghost" onClick={() => setDrill({ title: `${p.stage} campaigns`, items: p.items })}>{p.stage}: <b>{p.items.length}</b></button>)}</div>
            </section>
            <section className="card"><h3>Workload <a href={href('mc-workload')} style={{ float: 'right', fontSize: 13, fontWeight: 400 }}>Team workload →</a></h3>
              {!x.workload.people.length ? <Empty>No assigned work.</Empty> : <ul className="mc-log">{x.workload.people.map((p: J) => (
                <li key={p.id}><button className="linkbtn" onClick={() => setDrill({ title: `${p.name}: open tasks`, items: p.tasks })}><b>{p.name}</b></button> · {plural(p.open, 'open task')} · {p.remainingHours} h estimated
                  {p.capacity != null ? <> · <span style={p.overloaded ? { color: 'var(--bad)' } : undefined}>{p.load}% of capacity this week</span></> : <span className="muted"> · capacity not set</span>}</li>
              ))}</ul>}
              {x.workload.unassigned.length > 0 && <p style={{ marginBottom: 0 }}><button className="linkbtn" style={{ color: 'var(--warn)' }} onClick={() => setDrill({ title: 'Unassigned tasks', items: x.workload.unassigned })}>{plural(x.workload.unassigned.length, 'unassigned task')}</button></p>}
            </section>
          </div>
          <section className="card"><h3>Recent decisions</h3>
            {!x.decisions.length ? <Empty>No decisions yet.</Empty> : <ul className="mc-log">{x.decisions.map((e: Item, i: number) => <li key={i}><a href={href(e.link)}>{e.title}</a> <span className="muted">· {e.detail}</span></li>)}</ul>}
          </section>
        </>
      )}</Loaded>
      {drill && <ItemsModal title={drill.title} items={drill.items} onClose={() => setDrill(null)} />}
    </>
  );
}

/* ---------------- Brand work summary (on each brand page) ---------------- */

export function BrandWork({ id }: { id: string }) {
  const d = useLoad(() => api.get<J>(`/api/mcc/brands/${id}/work`), [id]);
  return (
    <><Loaded state={d}>{x => (
      <section className="card">
        <h3>Work <Stage s={x.health.level} /></h3>
        {x.launch && <div className="infobox">Not launched yet. {x.launch.length ? `Still needed: ${x.launch.join(' ')}` : 'Ready to make active.'} <a href={href(`mc-launch/${id}`)}>Launch tracker →</a></div>}
        {x.health.reasons.length > 0 && <ul style={{ margin: '0 0 10px', paddingLeft: 18, fontSize: 14 }}>{x.health.reasons.map((r: J, i: number) => <li key={i}><a href={href(r.link)}>{r.reason}</a> <span className="muted">· next: {r.next}</span></li>)}</ul>}
        <DefList items={[
          ['Next milestone', x.nextMilestone ? <a href={href(x.nextMilestone.link)}>{fmtDate(x.nextMilestone.date)}: {x.nextMilestone.title}</a> : 'None scheduled'],
          ['Last verified publication', x.lastVerified ? fmtDate(x.lastVerified.slice(0, 10)) : 'None'],
          ['Open tasks', `${x.openTasks}`], ['Approvals waiting', `${x.approvalsPending}`],
          ['Approved budget (share)', monies(x.budget.approved)], ['Spend (share)', monies(x.budget.actual)],
        ]} />
        <h4>Campaigns ({x.campaigns.length})</h4>
        {!x.campaigns.length ? <Empty>No campaigns.</Empty> : <ul className="mc-log">{x.campaigns.map((c: J) => (
          <li key={c.id}><a href={href(`campaign/${c.id}`)}>{c.name}</a> <Stage s={c.stage} /> <span className="muted">· {c.owner}{c.startDate ? ` · ${fmtDate(c.startDate)}` : ''}{c.shared ? ' · shared with other brands' : ''}</span></li>
        ))}</ul>}
        {x.upcoming.length > 0 && <><h4>Scheduled</h4><ul className="mc-log">{x.upcoming.map((u: J, i: number) => <li key={i}><a href={href(u.link)}>{u.title}</a> <span className="muted">· {String(u.at).replace('T', ' ')}</span></li>)}</ul></>}
        <h4>Assets ({x.assets.length}) <a href={href('mc-assets')} style={{ fontSize: 13, fontWeight: 400 }}>Asset library →</a></h4>
        {!x.assets.length ? <Empty>No assets recorded.</Empty> : <ul className="mc-log">{x.assets.map((s: J) => <li key={s.id}>{s.title} <span className="muted">· {s.type}{s.inherited ? ' · from a parent brand' : ''}</span> <Stage s={s.status} /></li>)}</ul>}
      </section>
    )}</Loaded>
    <ObjectivesPanel type="brand" id={id} /></>
  );
}

/* ---------------- Brand launch tracker ---------------- */

export function LaunchTracker() {
  const d = useLoad(() => api.get<J>('/api/mcc/launches'), []);
  return (
    <>
      <PageHead title="Brand launch tracker" crumb={crumb} sub="A brand goes active only with an approved launch, an owner, a complete identity checklist and a channel plan. Legal jurisdictions also need the executive’s recorded clearance." />
      <Loaded state={d}>{({ launches }) => (
        <DataTable rows={launches} rowKey={(r: J) => r.id} empty="No brands waiting to launch." columns={[
          { label: 'Brand', render: (r: J) => <><a href={href(`mc-launch/${r.id}`)}><b>{r.path}</b></a><div className="muted" style={{ fontSize: 12 }}>{r.category}</div></> },
          { label: 'Status', render: (r: J) => <>{r.status}{r.missed && <div style={{ fontSize: 12, color: 'var(--bad)' }}>Missed launch date</div>}</> },
          { label: 'Planned launch', render: (r: J) => r.launchDate ? fmtDate(r.launchDate) : <span className="muted">Not set</span> },
          { label: 'Owner', render: (r: J) => r.owner ?? <span style={{ color: 'var(--warn)' }}>None</span> },
          { label: 'Checklist', render: (r: J) => `${r.done} of ${r.total}` },
          { label: 'Sign-offs', render: (r: J) => <>{r.category === 'Jurisdiction' && <div>{r.legalCleared ? '✓' : '—'} Legal clearance</div>}<div>{r.ready ? '✓' : '—'} Ready</div><div>{r.approved ? '✓' : '—'} Approved</div></> },
          { label: 'Still needed', render: (r: J) => r.status === 'Active' ? <span className="muted">Launched</span> : r.problems.length ? <span style={{ fontSize: 13 }}>{r.problems.join(' ')}</span> : <b>Ready to make active</b> },
        ]} />
      )}</Loaded>
    </>
  );
}

export function LaunchPage({ id }: { id: string }) {
  const toast = useToast();
  const d = useLoad(() => api.get<J>(`/api/mcc/launches/${id}`), [id]);
  const [modal, setModal] = useState<'' | 'edit' | 'ready' | 'legal' | 'decide'>('');
  const act = (action: string, body: J = {}) => api.post(`/api/mcc/launches/${id}/${action}`, body).then(() => { toast('Saved.'); d.reload(); });
  return (
    <Loaded state={d}>{x => {
      const b = x.brand, l = x.launch ?? { checklist: {}, rev: 0 };
      const pending = b.status === 'Planned' || b.status === 'In development';
      const jur = b.category === 'Jurisdiction';
      return (
        <>
          <PageHead title={`Launch: ${b.name}`} crumb={<a href={href('mc-launches')}>Brand launch tracker</a>} sub={<>{b.path} · {b.status}</>}
            actions={pending && <>
              {x.canEdit && <button className="btn ghost" onClick={() => setModal('edit')}>Edit launch plan</button>}
              {x.canEdit && !l.readyAt && <button className="btn ghost" onClick={() => setModal('ready')}>Submit as ready</button>}
              {x.isExecutive && jur && !l.legalClearedAt && x.launch && <button className="btn ghost" onClick={() => setModal('legal')}>Record legal clearance</button>}
              {x.isExecutive && l.readyAt && !l.approvedAt && <button className="btn primary" onClick={() => setModal('decide')}>Approve or return</button>}
              {x.canEdit && !x.problems.length && <button className="btn primary" onClick={() => act('activate').catch(e => toast(e.message))}>Make active</button>}
            </>} />
          {pending && (x.problems.length ? <div className="warnbox"><b>Still needed:</b> {x.problems.join(' ')}</div> : <div className="infobox">Everything is in place. It can be made active.</div>)}
          <section className="card"><h3>Identity checklist</h3>
            <DataTable empty="Nothing to show." rows={x.items as string[]} rowKey={k => k} columns={[
              { label: 'Item', render: k => <b>{k}</b> },
              { label: 'State', render: k => { const it = l.checklist[k]; return it?.state ? <Pill cls={it.state === 'Done' ? 'ok' : ''}>{it.state}</Pill> : <span className="muted">Open</span>; } },
              { label: 'Asset or note', render: k => { const it = l.checklist[k]; const as = it?.assetId && x.assets.find((s: J) => s.id === it.assetId); return <>{as && <span>{as.title} (v{as.version})</span>}{it?.note && <div className="muted" style={{ fontSize: 13 }}>{it.note}</div>}</>; } },
            ]} />
          </section>
          <section className="card"><h3>Plan and sign-offs</h3>
            <DefList items={[
              ['Channel plan', l.channelPlan && <span style={{ whiteSpace: 'pre-wrap' }}>{l.channelPlan}</span>], ['Owner', b.ownerName],
              ...(jur ? [['Practice areas authorized', b.practiceAreas.join(', ') || 'None recorded'], ['Licensing reference', l.licensingRef], ['Entity that may advertise', l.entityName],
                ['Advertising rules', l.advertisingNote], ['Legal clearance', l.legalClearedAt ? `${fmtDateTime(l.legalClearedAt)} by ${l.legalClearedByName}` : 'Not recorded']] as [string, ReactNode][] : []),
              ['Ready', l.readyAt ? `${fmtDateTime(l.readyAt)} by ${l.readyByName}` : 'Not submitted'], ['Approved', l.approvedAt ? `${fmtDateTime(l.approvedAt)} by ${l.approvedByName}` : 'Not approved'],
              ['First performance review', l.firstReviewDate && fmtDate(l.firstReviewDate)], ['Notes', l.notes],
            ]} />
            <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>Changing the checklist or plan after sign-off sends it back for readiness and approval.</p>
          </section>
          <section className="card"><h3>History</h3><HistoryList items={x.history} /></section>
          {modal === 'edit' && <LaunchForm x={x} l={l} onClose={() => setModal('')} onDone={d.reload} />}
          {modal === 'ready' && <FormModal title="Submit as ready" fields={[{ k: 'comment', l: 'Note for the executive', t: 'textarea', rows: 3 }]} onClose={() => setModal('')} submitLabel="Submit" onSubmit={v => act('ready', v)} />}
          {modal === 'legal' && <FormModal title="Record legal clearance" onClose={() => setModal('')} submitLabel="Record clearance"
            intro={<p style={{ marginTop: 0 }}>You confirm licensing ({l.licensingRef || 'not recorded'}), the entity ({l.entityName || 'not recorded'}), the practice areas ({b.practiceAreas.join(', ') || 'none'}) and the advertising rules for {b.path}.</p>}
            fields={[{ k: 'comment', l: 'Note', t: 'textarea', rows: 2 }]} onSubmit={v => act('legal', v)} />}
          {modal === 'decide' && <FormModal title={`Launch ${b.name}`} onClose={() => setModal('')} initial={{ decision: 'Approve' }} submitLabel="Record decision"
            fields={[{ k: 'decision', l: 'Decision', t: 'select', blank: false, o: [['Approve', 'Approve'], ['Return', 'Return for changes']] }, { k: 'comment', l: 'Comment', t: 'textarea', rows: 3, help: 'Required when returning.' }]}
            onSubmit={v => act('decide', v)} />}
        </>
      );
    }}</Loaded>
  );
}

function LaunchForm({ x, l, onClose, onDone }: { x: J; l: J; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const jur = x.brand.category === 'Jurisdiction';
  const assetOpts = x.assets.map((s: J) => [s.id, `${s.title} (${s.assetType}, v${s.version})`] as [string, string]);
  const fields: Field[] = [
    ...LAUNCH_ITEMS.flatMap((k, i): Field[] => [
      { k: `s${i}`, l: k, t: 'select', o: [['Done', 'Done'], ['Not applicable', 'Not applicable']], blank: 'Open' },
      { k: `a${i}`, l: `${k}: approved asset`, t: 'select', o: assetOpts, blank: 'None', when: v => v[`s${i}`] === 'Done' && assetOpts.length > 0 },
      { k: `n${i}`, l: `${k}: note`, help: 'Required when not applicable.', when: v => !!v[`s${i}`] },
    ]),
    { k: 'h1', l: 'Plan', t: 'h' },
    { k: 'channelPlan', l: 'Channel plan', t: 'textarea', rows: 4, full: true, help: 'Each proposed channel: audience fit, cost, owner, cadence and whether a shared account is used.' },
    ...(jur ? [{ k: 'h2', l: 'Legal jurisdiction', t: 'h' }, { k: 'licensingRef', l: 'Licensing / authorization reference' }, { k: 'entityName', l: 'Entity that may advertise' },
      { k: 'advertisingNote', l: 'Advertising rules reviewed', t: 'textarea', rows: 2 }] as Field[] : []),
    { k: 'firstReviewDate', l: 'First performance review', t: 'date' }, { k: 'notes', l: 'Notes', t: 'textarea', rows: 2 },
  ];
  const initial: J = { channelPlan: l.channelPlan ?? '', licensingRef: l.licensingRef ?? '', entityName: l.entityName ?? '', advertisingNote: l.advertisingNote ?? '', firstReviewDate: l.firstReviewDate ?? '', notes: l.notes ?? '' };
  LAUNCH_ITEMS.forEach((k, i) => { const it = l.checklist[k] ?? {}; initial[`s${i}`] = it.state ?? ''; initial[`a${i}`] = it.assetId ?? ''; initial[`n${i}`] = it.note ?? ''; });
  return (
    <FormModal title={`Launch plan: ${x.brand.name}`} fields={fields} initial={initial} onClose={onClose} onSubmit={async v => {
      const checklist = Object.fromEntries(LAUNCH_ITEMS.map((k, i) => [k, { state: v[`s${i}`] ?? '', assetId: v[`a${i}`] || null, note: v[`n${i}`] ?? '' }]).filter(([, it]) => (it as J).state));
      const r = await api.put<{ reset?: boolean }>(`/api/mcc/launches/${x.brand.id}`, { checklist, channelPlan: v.channelPlan ?? '', licensingRef: v.licensingRef ?? '', entityName: v.entityName ?? '', advertisingNote: v.advertisingNote ?? '', firstReviewDate: v.firstReviewDate ?? '', notes: v.notes ?? '', rev: l.rev ?? 0 });
      toast(r.reset ? 'Saved. The sign-offs need redoing.' : 'Saved.'); onDone();
    }} />
  );
}

/* ---------------- Asset library ---------------- */

export function AssetLibrary() {
  const me = useMe(), brands = useBrands();
  const [brand, setBrand] = useState(''), [type, setType] = useState(''), [status, setStatus] = useState('current');
  const d = useLoad(() => api.get<{ assets: J[] }>(`/api/mcc/assets${brand ? `?brand=${brand}` : ''}`), [brand]);
  const [open, setOpen] = useState<string | null>(null), [adding, setAdding] = useState(false);
  return (
    <>
      <PageHead title="Brand asset library" crumb={crumb} sub="Approved logos, colours, fonts, taglines, photography, templates, disclaimers and folder links, with version, rights and approval. Files stay in Letterhead & logos, Canva or Box."
        actions={<button className="btn primary" onClick={() => setAdding(true)}>Add asset</button>} />
      <div className="toolbar">
        <select aria-label="Brand" value={brand} onChange={e => setBrand(e.target.value)}><option value="">All brands</option>{brandOptions(brands.data?.brands ?? [], () => true).map(([id, p]) => <option key={id} value={id}>{p}</option>)}</select>
        <select aria-label="Type" value={type} onChange={e => setType(e.target.value)}><option value="">All types</option>{ASSET_TYPES.map(t => <option key={t}>{t}</option>)}</select>
        <select aria-label="Status" value={status} onChange={e => setStatus(e.target.value)}><option value="current">Approved and draft</option><option value="Approved">Approved</option><option value="Draft">Needs approval</option><option value="Archived">Archived</option></select>
      </div>
      <Loaded state={d}>{({ assets }) => (
        <DataTable rows={assets.filter(s => (!type || s.assetType === type) && (status === 'current' ? s.status !== 'Archived' : s.status === status))} rowKey={s => s.id} no={s => s.number} empty="No assets recorded."
          search={{ placeholder: 'Search assets', text: s => [s.title, s.assetType, s.usageRights, ...s.brands.map((b: J) => b.path)].join(' ') }}
          columns={[
            { label: 'Asset', render: s => <><button className="linkbtn" onClick={() => setOpen(s.id)}><b>{s.title}</b></button><div className="muted" style={{ fontSize: 12 }}>{s.assetType} · v{s.version}</div></> },
            { label: 'Brands', render: s => <span style={{ fontSize: 13 }}>{s.brands.map((b: J) => b.path).join('; ')}</span> },
            { label: 'Rights', render: s => <>{s.usageRights ? <span style={{ fontSize: 13 }}>{s.usageRights}</span> : <span style={{ color: 'var(--warn)' }}>Not recorded</span>}
              {s.expiresOn && <div style={{ fontSize: 12, color: s.expired ? 'var(--bad)' : s.expiresSoon ? 'var(--warn)' : undefined }}>{s.expired ? 'Expired' : 'Expires'} {fmtDate(s.expiresOn)}</div>}</> },
            { label: 'Approval', render: s => <><Stage s={s.status} />{s.approvedAt && <div className="muted" style={{ fontSize: 12 }}>{s.approvedByName}, {fmtDate(s.approvedAt.slice(0, 10))}</div>}</> },
            { label: 'File', render: s => s.link ? <SourceLink url={s.link} /> : s.docTitle ? <a href={href(s.docSection === 'brand' ? 'brand' : 'documents')}>{s.docTitle}</a> : '' },
          ]} />
      )}</Loaded>
      {adding && me.data && brands.data && <AssetForm me={me.data} brandsOpts={brandOptions(brands.data.brands)} onClose={() => setAdding(false)} onDone={d.reload} />}
      {open && <AssetModal id={open} me={me.data} brandsOpts={brandOptions(brands.data?.brands ?? [])} onClose={() => setOpen(null)} onChange={d.reload} />}
    </>
  );
}

function useFiles() { return useLoad(() => api.get<{ files: J[] }>('/api/mcc/assets/files'), []); }
const fileFields = (files: J[]): Field[] => [
  { k: 'link', l: 'Link (Canva, Box, website)', t: 'url', full: true },
  { k: 'teamDocId', l: 'Or a file in Letterhead & logos / Team documents', t: 'select', blank: 'None', o: files.map(f => [f.id, `${f.section === 'brand' ? 'Letterhead & logos' : 'Team documents'}: ${f.title}`] as [string, string]) },
];

function AssetForm({ me, brandsOpts, asset, onClose, onDone }: { me: McMe; brandsOpts: [string, string][]; asset?: J; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const files = useFiles();
  if (!files.data) return null;
  const fields: Field[] = [
    { k: 'title', l: 'Title', req: true, full: true }, { k: 'assetType', l: 'Type', t: 'select', req: true, o: ASSET_TYPES },
    { k: 'ownerId', l: 'Owner', t: 'select', o: people(me), blank: 'None' },
    { k: 'brandIds', l: 'Brands', t: 'multi', req: true, o: brandsOpts, help: 'Sub-brands use their parent’s approved assets automatically.' },
    ...(asset ? [] : [...fileFields(files.data.files), { k: 'note', l: 'Version note' } as Field]),
    { k: 'usageRights', l: 'Usage rights', t: 'textarea', rows: 2, help: 'Who may use it, where, and any licence terms. Needed before approval.' },
    { k: 'expiresOn', l: 'Rights expire on', t: 'date' }, { k: 'notes', l: 'Notes', t: 'textarea', rows: 2 },
  ];
  return <FormModal title={asset ? `Edit ${asset.title}` : 'Add an asset'} fields={fields} initial={asset ? { ...asset, ownerId: asset.ownerId ?? '' } : { brandIds: [] }} onClose={onClose} onSubmit={async v => {
    const payload = { title: v.title, assetType: v.assetType, brandIds: v.brandIds, ownerId: v.ownerId || null, usageRights: v.usageRights ?? '', expiresOn: v.expiresOn ?? '', notes: v.notes ?? '' };
    if (asset) await api.put(`/api/mcc/assets/${asset.id}`, { ...payload, rev: asset.rev });
    else await api.post('/api/mcc/assets', { ...payload, link: v.link ?? '', teamDocId: v.teamDocId || null, note: v.note ?? '' });
    toast(asset ? 'Saved.' : 'Asset added. It needs approval before use.'); onDone();
  }} />;
}

function AssetModal({ id, me, brandsOpts, onClose, onChange }: { id: string; me?: McMe; brandsOpts: [string, string][]; onClose: () => void; onChange: () => void }) {
  const toast = useToast();
  const d = useLoad(() => api.get<J>(`/api/mcc/assets/${id}`), [id]);
  const files = useFiles();
  const [modal, setModal] = useState<'' | 'edit' | 'version' | 'archive'>('');
  const done = () => { d.reload(); onChange(); };
  const act = (a: string, body: J = {}) => api.post(`/api/mcc/assets/${id}/${a}`, body).then(() => { toast('Saved.'); done(); }).catch(e => toast(e.message));
  return (
    <Modal title="Asset" onClose={onClose}>
      <Loaded state={d}>{({ asset: s, versions, history }) => (
        <>
          <h3 style={{ marginTop: 0 }}>{s.title} <Stage s={s.status} /></h3>
          <DefList items={[['Type', s.assetType], ['Version', `v${s.version}`], ['Brands', s.brands.map((b: J) => b.path).join('; ')], ['Owner', s.ownerName], ['Usage rights', s.usageRights],
            ['Rights expire', s.expiresOn && fmtDate(s.expiresOn)], ['Approved', s.approvedAt ? `${fmtDateTime(s.approvedAt)} by ${s.approvedByName}` : ''], ['Archived because', s.archivedReason], ['Notes', s.notes]]} />
          <div className="mc-acts" style={{ margin: '10px 0' }}>
            {s.status === 'Draft' && s.canApprove && <button className="btn sm primary" onClick={() => act('approve')}>Approve v{s.version}</button>}
            {s.canEdit && s.status !== 'Archived' && <button className="btn sm" onClick={() => setModal('version')}>New version</button>}
            {s.canEdit && <button className="btn sm ghost" onClick={() => setModal('edit')}>Edit details</button>}
            {isEditor(me) && (s.status === 'Archived' ? <button className="btn sm ghost" onClick={() => act('restore')}>Restore</button> : <button className="btn sm ghost danger" onClick={() => setModal('archive')}>Archive</button>)}
            <DeleteRecord type="mc-asset" id={s.id} onDone={() => { onClose(); onChange(); }} />
          </div>
          {s.status === 'Draft' && !s.canApprove && <p className="muted" style={{ fontSize: 13 }}>Waiting for approval{['Logo', 'Colour palette', 'Font', 'Tagline', 'Disclaimer'].includes(s.assetType) ? ' by the executive (brand identity and disclaimers)' : ''}.</p>}
          <h4>Versions</h4>
          <ul className="mc-log">{versions.map((v: J) => (
            <li key={v.id}>v{v.version} · {v.link ? <SourceLink url={v.link} /> : v.docTitle} <span className="muted">· {v.createdByName}, {fmtDate(v.createdAt.slice(0, 10))}{v.note ? ` · ${v.note}` : ''}{v.approvedAt ? ` · approved by ${v.approvedByName}` : ''}</span></li>
          ))}</ul>
          <h4>History</h4><HistoryList items={history} />
          {modal === 'edit' && me && <AssetForm me={me} brandsOpts={brandsOpts} asset={s} onClose={() => setModal('')} onDone={done} />}
          {modal === 'version' && files.data && <FormModal title={`${s.title}: version ${s.version + 1}`} fields={[...fileFields(files.data.files), { k: 'note', l: 'What changed' }]} onClose={() => setModal('')}
            intro={s.status === 'Approved' ? <div className="warnbox">The new version needs approval before it is used; version {s.version} stays on record.</div> : undefined}
            onSubmit={async v => { await api.post(`/api/mcc/assets/${id}/version`, { link: v.link ?? '', teamDocId: v.teamDocId || null, note: v.note ?? '', rev: s.rev }); toast('Version added.'); done(); }} />}
          {modal === 'archive' && <FormModal title={`Archive ${s.title}`} fields={[{ k: 'reason', l: 'Why', t: 'textarea', req: true, rows: 2 }]} onClose={() => setModal('')} submitLabel="Archive"
            onSubmit={async v => { await api.post(`/api/mcc/assets/${id}/archive`, v); toast('Archived.'); done(); }} />}
        </>
      )}</Loaded>
    </Modal>
  );
}

/* ---------------- Specialist workflows ---------------- */

const SPECIAL_FIELDS: Record<SpecialistKind, Field[]> = {
  Publishing: [{ k: 'notes', l: 'Notes', t: 'textarea', rows: 2 }],
  'Podcast / video': [{ k: 'episodeNumber', l: 'Episode number' }, { k: 'guest', l: 'Guest', help: 'A guest needs a recorded release / consent before publishing.' }, { k: 'recordingDate', l: 'Recording date', t: 'date' },
    { k: 'masterAssetLink', l: 'Master recording', t: 'url', full: true }, { k: 'distributionLinks', l: 'Distribution links', t: 'textarea', rows: 2 }],
  'Website / SEO': [{ k: 'pageUrl', l: 'Page', t: 'url', full: true }, { k: 'targetKeyword', l: 'Target keyword' }, { k: 'baseline', l: 'Baseline', t: 'textarea', rows: 2, help: 'Write “not measured yet” rather than guessing.' },
    { k: 'screenshotsLink', l: 'Verification screenshots', t: 'url', full: true }, { k: 'monitoring', l: 'Errors and performance after publishing', t: 'textarea', rows: 2 }],
  'Email / outreach': [{ k: 'segment', l: 'Audience segment' }, { k: 'directory', l: 'Contact directory or list' }, { k: 'results', l: 'Delivery, bounce, unsubscribe and click results (with source)', t: 'textarea', rows: 3 }],
  'Event / partnership': [{ k: 'partner', l: 'Partner' }, { k: 'eventDate', l: 'Event date', t: 'date' }, { k: 'venue', l: 'Venue or platform' }, { k: 'registrationUrl', l: 'Registration', t: 'url', full: true },
    { k: 'attendees', l: 'Attendees (actual)', t: 'number' }, { k: 'results', l: 'Results and follow-up', t: 'textarea', rows: 2 }],
  'Product launch': [{ k: 'product', l: 'Product or module' }, { k: 'targetMarket', l: 'Target market' }, { k: 'valueProposition', l: 'Value proposition', t: 'textarea', rows: 2 },
    { k: 'pricingStatus', l: 'Pricing', t: 'select', blank: false, o: ['Pending', 'Approved', 'Free resource'], help: 'Never invent pricing: leave it pending until approved.' },
    { k: 'pricing', l: 'Approved pricing', when: v => v.pricingStatus === 'Approved' }, { k: 'readinessOwnerId', l: 'Readiness owner', t: 'select', blank: 'None' },
    { k: 'landingPage', l: 'Landing page', t: 'url', full: true }, { k: 'postLaunchReview', l: 'Post-launch review', t: 'date' }],
  Property: [{ k: 'listingUrl', l: 'Public listing', t: 'url', full: true }, { k: 'inquiries', l: 'Inquiries (total only)', t: 'number', help: 'Totals only: no names or private details here.' }, { k: 'notes', l: 'Notes', t: 'textarea', rows: 2 }],
  Foundation: [{ k: 'partners', l: 'Partners', t: 'textarea', rows: 2 }, { k: 'impact', l: 'Impact reporting', t: 'textarea', rows: 3, help: 'Record donations only as permitted.' }],
};

/** The specialist tab on a campaign: details, checks and what is still blocking scheduling. */
export function SpecialistPanel({ campaignId }: { campaignId: string }) {
  const toast = useToast();
  const me = useMe();
  const d = useLoad(() => api.get<J>(`/api/mcc/campaigns/${campaignId}/specialist`), [campaignId]);
  const [edit, setEdit] = useState(false), [check, setCheck] = useState<J | null>(null);
  return (
    <Loaded state={d}>{({ specialist: sp, editions, canEdit }) => !sp ? <Empty>This campaign type has no specialist workflow.</Empty> : (
      <>
        <section className="card">
          <h3>{sp.kind} {canEdit && <button className="btn sm ghost" style={{ float: 'right' }} onClick={() => setEdit(true)}>Edit details</button>}</h3>
          {sp.problems.length > 0 ? <div className="warnbox"><b>Content can’t be scheduled yet:</b> {sp.problems.join(' ')}</div> : <div className="infobox">Specialist checks are complete.</div>}
          {sp.kind === 'Publishing' && <p>Edition: {sp.edition ? <>{sp.edition.label} · {sp.edition.status} · {sp.edition.live ? 'listing live' : 'listing not live yet'} <a href={href('studio-tracker')}>Publishing Studio →</a></> : <span className="muted">Not linked</span>}</p>}
          <DefList items={SPECIAL_FIELDS[sp.kind as SpecialistKind].filter(f => f.t !== 'h').map(f => [f.l, fieldText(f, sp.fields[f.k], me.data)] as [string, ReactNode])} />
        </section>
        <section className="card"><h3>Checks</h3>
          <ul className="mc-log">{sp.checkList.map((c: J) => (
            <li key={c.key}>{c.done ? '✓' : '○'} <b>{c.label}</b> {c.who === 'executive' && <Pill cls="info">Executive</Pill>}
              {c.done && <span className="muted"> · {c.done.byName}, {fmtDateTime(c.done.at)}{c.done.note ? ` · ${c.done.note}` : ''}</span>}
              {c.canSign && <button className="btn sm ghost" style={{ marginLeft: 8 }} onClick={() => c.done ? api.post(`/api/mcc/campaigns/${campaignId}/specialist/check`, { key: c.key, done: false }).then(d.reload).catch(e => toast(e.message)) : setCheck(c)}>{c.done ? 'Undo' : 'Record'}</button>}</li>
          ))}</ul>
        </section>
        {edit && <FormModal title={`${sp.kind} details`} onClose={() => setEdit(false)} initial={{ ...sp.fields, editionId: sp.fields.editionId ?? '', readinessOwnerId: sp.fields.readinessOwnerId ?? '', attendees: sp.fields.attendees ?? '', inquiries: sp.fields.inquiries ?? '' }}
          fields={[...(sp.kind === 'Publishing' ? [{ k: 'editionId', l: 'Edition (Publishing Studio)', t: 'select', blank: 'Not linked', o: editions.map((e: J) => [e.id, `${e.label} · ${e.status}${e.live ? ' · live' : ''}`]) } as Field] : []),
            ...SPECIAL_FIELDS[sp.kind as SpecialistKind].map(f => f.k === 'readinessOwnerId' ? { ...f, o: people(me.data) } : f)]}
          onSubmit={async v => {
            const fields: J = { ...v };
            for (const k of ['attendees', 'inquiries']) if (k in fields) fields[k] = fields[k] === '' || fields[k] == null ? null : Number(fields[k]);
            for (const k of ['editionId', 'readinessOwnerId']) if (k in fields) fields[k] = fields[k] || null;
            if (fields.pricingStatus && fields.pricingStatus !== 'Approved') fields.pricing = '';
            await api.put(`/api/mcc/campaigns/${campaignId}/specialist`, { fields, rev: sp.rev }); toast('Saved.'); d.reload();
          }} />}
        {check && <FormModal title={check.label} onClose={() => setCheck(null)} fields={[{ k: 'note', l: 'Note or reference', help: 'For example where the release or test results are kept. No passwords or private details.' }]} submitLabel="Record"
          onSubmit={async v => { await api.post(`/api/mcc/campaigns/${campaignId}/specialist/check`, { key: check.key, done: true, note: v.note ?? '' }); toast('Recorded.'); d.reload(); }} />}
      </>
    )}</Loaded>
  );
}
function fieldText(f: Field, v: unknown, me?: McMe): ReactNode {
  if (v === null || v === undefined || v === '') return f.k === 'inquiries' || f.k === 'attendees' ? unavailable : '';
  if (f.t === 'url') return <a href={String(v)} target="_blank" rel="noopener noreferrer">{String(v)} ↗</a>;
  if (f.t === 'date') return fmtDate(String(v));
  if (f.k === 'readinessOwnerId') return me?.people.find(p => p.id === v)?.name ?? '';
  return <span style={{ whiteSpace: 'pre-wrap' }}>{String(v)}</span>;
}
export const hasSpecialist = (campaignType: string) => !!specialistKind(campaignType);

export function SpecialistTrackers() {
  const [kind, setKind] = useState<SpecialistKind>('Publishing');
  const d = useLoad(() => api.get<J>('/api/mcc/specialist'), []);
  return (
    <>
      <PageHead title="Specialist trackers" crumb={crumb} sub="Publishing, podcast and video, website and SEO, email and outreach, events, product launches, properties and the foundation. Each campaign of these types carries its own details and checks." />
      <Loaded state={d}>{({ campaigns, counts }) => (
        <>
          <div className="tabs">{SPECIALIST_KINDS.map(k => <button key={k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>{k} ({counts[k]})</button>)}</div>
          <DataTable rows={campaigns.filter((x: J) => x.kind === kind)} rowKey={(x: J) => x.id} no={(x: J) => x.number} empty={`No ${kind.toLowerCase()} campaigns. Create a campaign of that type in the Campaign manager.`} columns={[
            { label: 'Campaign', render: (x: J) => <><a href={href(`campaign/${x.id}`)}><b>{x.name}</b></a><div className="muted" style={{ fontSize: 12 }}>{x.brands.join('; ')}</div></> },
            { label: 'Stage', render: (x: J) => <Stage s={x.stage} /> }, { label: 'Owner', render: (x: J) => x.ownerName },
            { label: 'Details', render: (x: J) => <span style={{ fontSize: 13 }}>{summary(x)}</span> },
            { label: 'Checks', render: (x: J) => `${x.checkList.filter((c: J) => c.done).length} of ${x.checkList.length}` },
            { label: 'Blocking', render: (x: J) => x.problems.length ? <span style={{ fontSize: 13, color: 'var(--warn)' }}>{x.problems.join(' ')}</span> : <span className="muted">Nothing</span> },
          ]} />
          {kind === 'Publishing' && <p className="muted" style={{ fontSize: 13 }}>Book production stays in the <a href={href('studio-tracker')}>Publishing Studio</a>; launch posts wait until the listing is live there, or are labelled as preorder.</p>}
          {kind === 'Email / outreach' && <p className="muted" style={{ fontSize: 13 }}>Sending stays in <a href={href('email')}>Email lists</a> and <a href={href('mailings')}>Mailings</a>, which never send to suppressed contacts.</p>}
        </>
      )}</Loaded>
    </>
  );
}
const summary = (x: J) => {
  const f = x.fields;
  switch (x.kind) {
    case 'Publishing': return x.edition ? `${x.edition.label}${x.edition.live ? ' · live' : ' · not live'}` : 'Edition not linked';
    case 'Podcast / video': return [f.episodeNumber && `Episode ${f.episodeNumber}`, f.guest, f.recordingDate && `recorded ${fmtDate(f.recordingDate)}`].filter(Boolean).join(' · ');
    case 'Website / SEO': return [f.pageUrl, f.targetKeyword].filter(Boolean).join(' · ');
    case 'Email / outreach': return [f.segment, f.directory].filter(Boolean).join(' · ');
    case 'Event / partnership': return [f.partner, f.eventDate && fmtDate(f.eventDate), f.attendees != null && `${f.attendees} attended`].filter(Boolean).join(' · ');
    case 'Product launch': return [f.product, `pricing ${String(f.pricingStatus).toLowerCase()}`, x.checks.go ? 'go recorded' : 'no go decision'].filter(Boolean).join(' · ');
    case 'Property': return [f.listingUrl ? 'listing recorded' : 'no listing yet', f.inquiries != null && `${f.inquiries} inquiries`].filter(Boolean).join(' · ');
    default: return f.partners || '';
  }
};

/* ---------------- Team workload ---------------- */

export function TeamWorkload() {
  const toast = useToast();
  const d = useLoad(() => api.get<J>('/api/mcc/workload'), []);
  const [drill, setDrill] = useState<{ title: string; items: Item[] } | null>(null), [cap, setCap] = useState<J | null>(null);
  const me = useMe();
  return (
    <>
      <PageHead title="Team workload" crumb={crumb} sub="Estimated hours of open work against each person’s weekly capacity. Task counts alone don’t measure performance." />
      <Loaded state={d}>{x => (
        <>
          <section className="card"><h3>People</h3>
            <DataTable rows={x.people} rowKey={(p: J) => p.id} empty="No open work assigned." columns={[
              { label: 'Person', render: (p: J) => <button className="linkbtn" onClick={() => setDrill({ title: `${p.name}: open tasks`, items: p.tasks })}><b>{p.name}</b></button> },
              { label: 'Open tasks', num: true, render: (p: J) => p.open }, { label: 'Hours remaining', num: true, render: (p: J) => <>{p.remainingHours}{p.unestimated > 0 && <div className="muted" style={{ fontSize: 12 }}>+{p.unestimated} not estimated</div>}</> },
              { label: 'Due in 7 days', num: true, render: (p: J) => `${p.dueWeek} (${p.weekHours} h)` }, { label: 'Overdue', num: true, render: (p: J) => p.overdue ? <span style={{ color: 'var(--bad)' }}>{p.overdue}</span> : 0 },
              { label: 'Blocked', num: true, render: (p: J) => p.blocked },
              { label: 'Weekly capacity', render: (p: J) => <>{p.capacity != null ? `${p.capacity} h` : <span className="muted">Not set</span>}{x.canEdit && <button className="btn sm ghost" style={{ marginLeft: 6 }} onClick={() => setCap(p)}>Set</button>}</> },
              { label: 'This week', render: (p: J) => p.load == null ? <span className="muted">—</span> : <span style={p.overloaded ? { color: 'var(--bad)', fontWeight: 600 } : undefined}>{p.load}%{p.overloaded ? ' · over capacity' : ''}</span> },
            ]} />
            {x.canEdit && <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>To set capacity for someone with no open work, use <button className="linkbtn" style={{ textDecoration: 'underline' }} onClick={() => setCap({ id: '', name: '' })}>set capacity</button>.</p>}
          </section>
          <section className="card"><h3>Unassigned work ({x.unassigned.length})</h3>
            {!x.unassigned.length ? <Empty>Everything is assigned.</Empty> : <ul className="mc-log">{x.unassigned.map((i: Item, n: number) => <li key={n}><a href={href(i.link)}>{i.title}</a> <span className="muted">· {i.detail}</span></li>)}</ul>}
          </section>
          <section className="card"><h3>By brand</h3>
            <DataTable empty="Nothing to show." rows={x.byBrand} rowKey={(b: J) => b.id} columns={[
              { label: 'Brand', render: (b: J) => <a href={href(`mc-brand/${b.id}`)}>{b.name}</a> }, { label: 'Open tasks', num: true, render: (b: J) => b.open },
              { label: 'Estimated hours', num: true, render: (b: J) => <>{b.hours}{b.unestimated > 0 && <span className="muted"> (+{b.unestimated} not estimated)</span>}</> }, { label: 'Overdue', num: true, render: (b: J) => b.overdue },
            ]} />
          </section>
        </>
      )}</Loaded>
      {drill && <ItemsModal title={drill.title} items={drill.items} onClose={() => setDrill(null)} />}
      {cap && <FormModal title={cap.name ? `Weekly capacity: ${cap.name}` : 'Weekly capacity'} onClose={() => setCap(null)} initial={{ memberId: cap.id, hours: cap.capacity ?? '' }}
        fields={[...(cap.id ? [] : [{ k: 'memberId', l: 'Person', t: 'select', req: true, o: people(me.data) } as Field]), { k: 'hours', l: 'Hours a week for marketing work', t: 'number', help: 'Leave empty to clear.' }]}
        onSubmit={async v => { await api.put(`/api/mcc/capacity/${v.memberId || cap.id}`, { weeklyHours: v.hours === '' || v.hours == null ? null : Number(v.hours) }); toast('Saved.'); d.reload(); }} />}
    </>
  );
}

/* ---------------- Budget and spend ---------------- */

export function BudgetPage() {
  const toast = useToast();
  const d = useLoad(() => api.get<J>('/api/mcc/budget'), []);
  return (
    <>
      <PageHead title="Budget and spend" crumb={crumb} sub="Approved campaign budgets (including tax) against recorded marketing expenses. Currencies are never added together; shared campaigns are split by their cost shares."
        actions={<><a className="btn ghost" href={href('mk-expenses')}>Marketing expenses</a><button className="btn" onClick={() => api.download('/api/mcc/budget.csv', `marketing-budget-${businessToday()}.csv`).catch(e => toast((e as Error).message))}>Export</button></>} />
      <Loaded state={d}>{x => (
        <>
          <div className="tiles">
            <div className="tile"><div className="k">Approved budgets</div><div style={{ marginTop: 4 }}>{monies(x.totals.approved)}</div></div>
            <div className="tile"><div className="k">Proposed (not approved)</div><div style={{ marginTop: 4 }}>{monies(x.totals.proposed)}</div></div>
            <div className="tile"><div className="k">Recorded spend on campaigns</div><div style={{ marginTop: 4 }}>{monies(x.totals.actual)}</div></div>
          </div>
          <section className="card"><h3>By brand</h3>
            <DataTable empty="Nothing to show." rows={x.byBrand} rowKey={(b: J) => b.id} columns={[
              { label: 'Brand', render: (b: J) => <a href={href(`mc-brand/${b.id}`)}>{b.name}</a> }, { label: 'Approved budget (share)', render: (b: J) => monies(b.approved) }, { label: 'Spend (share)', render: (b: J) => monies(b.actual) },
            ]} />
          </section>
          <section className="card"><h3>Campaigns</h3>
            <DataTable rows={x.campaigns} rowKey={(r: J) => r.id} empty="No campaign budgets or spend recorded." columns={[
              { label: 'Campaign', render: (r: J) => <><a href={href(`campaign/${r.id}`)}><b>{r.name}</b></a><div className="muted" style={{ fontSize: 12 }}>{r.brands.join('; ')}</div></> },
              { label: 'Stage', render: (r: J) => <Stage s={r.stage} /> },
              { label: 'Budget', num: true, render: (r: J) => <>{money(r.budgetCents, r.currency)}{!r.approved && <div className="muted" style={{ fontSize: 12 }}>not approved</div>}</> },
              { label: 'Spent', num: true, render: (r: J) => <>{money(r.actual[r.currency] ?? 0, r.currency)}{r.otherCurrency.map((k: string) => <div key={k} className="muted" style={{ fontSize: 12 }}>+ {money(r.actual[k], k)} (not converted)</div>)}</> },
              { label: 'Variance', num: true, render: (r: J) => r.varianceCents == null ? <span className="muted">—</span> : <span style={r.varianceCents > 0 ? { color: 'var(--bad)' } : undefined}>{r.varianceCents > 0 ? '+' : ''}{money(r.varianceCents, r.currency)}</span> },
            ]} />
          </section>
          <section className="card"><h3>Marketing expenses not linked to a campaign</h3>
            {!x.unlinked.length ? <Empty>None.</Empty> : <DataTable empty="Nothing to show." rows={x.unlinked} rowKey={(r: J) => `${r.brand}${r.currency}`} columns={[
              { label: 'Brand (as recorded)', render: (r: J) => r.brand || <span className="muted">None</span> }, { label: 'Expenses', num: true, render: (r: J) => r.n }, { label: 'Total incl. tax', num: true, render: (r: J) => money(r.cents, r.currency) },
            ]} />}
          </section>
        </>
      )}</Loaded>
    </>
  );
}

/* ---------------- Monthly reports ---------------- */

export function Reports() {
  const me = useMe();
  const d = useLoad(() => api.get<{ reports: J[] }>('/api/mcc/reports'), []);
  const [adding, setAdding] = useState(false);
  const last = (() => { const t = businessToday(); const [y, m] = t.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; })();
  return (
    <>
      <PageHead title="Monthly reports" crumb={crumb} sub="Executive summary, brand scorecard, completed and delayed work, channel results, budget variance, risks, decisions and next month’s plan. Figures freeze when the report is submitted."
        actions={isEditor(me.data) && <button className="btn primary" onClick={() => setAdding(true)}>Start a report</button>} />
      <Loaded state={d}>{({ reports }) => (
        <DataTable rows={reports} rowKey={r => r.id} no={r => r.number} empty="No reports yet." columns={[
          { label: 'Month', render: r => <a href={href(`mc-report/${r.id}`)}><b>{monthName(r.period)}</b></a> }, { label: 'Status', render: r => <Stage s={r.status} /> },
          { label: 'Figures as of', render: r => fmtDateTime(r.generatedAt) }, { label: 'Submitted', render: r => r.submittedAt ? fmtDate(r.submittedAt.slice(0, 10)) : '—' },
        ]} />
      )}</Loaded>
      {adding && <FormModal title="Start a monthly report" fields={[{ k: 'period', l: 'Month (YYYY-MM)', req: true }]} initial={{ period: last }} onClose={() => setAdding(false)}
        onSubmit={async v => { const r = await api.post<{ id: string }>('/api/mcc/reports', v); go(`mc-report/${r.id}`); }} />}
    </>
  );
}
const monthName = (p: string) => new Date(`${p}-15T12:00:00Z`).toLocaleDateString('en-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export function ReportPage({ id }: { id: string }) {
  const toast = useToast();
  const d = useLoad(() => api.get<J>(`/api/mcc/reports/${id}`), [id]);
  const [modal, setModal] = useState<'' | 'edit' | 'decide'>('');
  const act = (a: string, body: J = {}) => api.post(`/api/mcc/reports/${id}/${a}`, body).then(() => { toast('Saved.'); d.reload(); }).catch(e => toast(e.message));
  return (
    <Loaded state={d}>{x => {
      const r = x.report, s = r.snapshot, t = s.totals ?? {}, p = x.prior?.totals;
      const cmp = (k: string) => p && p[k] != null ? <span className="muted" style={{ fontSize: 12 }}> (prior {p[k]})</span> : null;
      return (
        <>
          <PageHead title={`Marketing report: ${monthName(r.period)}`} crumb={<a href={href('mc-reports')}>Monthly reports</a>} sub={<><Stage s={r.status} /> Figures as of {fmtDateTime(r.generatedAt)}</>}
            actions={<>
              {x.canEdit && <button className="btn ghost" onClick={() => act('refresh')}>Refresh figures</button>}
              {x.canEdit && <button className="btn ghost" onClick={() => setModal('edit')}>Edit commentary</button>}
              {x.canEdit && <button className="btn primary" onClick={() => act('submit')}>Submit for approval</button>}
              {x.isExecutive && r.status === 'Submitted' && <button className="btn primary" onClick={() => setModal('decide')}>Approve or return</button>}
              <button className="btn ghost" onClick={() => api.download(`/api/mcc/reports/${id}/csv`, `marketing-report-${r.period}.csv`).catch(e => toast((e as Error).message))}>Export CSV</button>
              <button className="btn ghost" onClick={() => window.print()}>Print / PDF</button>
              <DeleteRecord type="mc-report" id={r.id} small={false} onDone={() => go('mc-reports')} />
            </>} />
          {r.status === 'Returned' && <div className="warnbox"><b>Returned:</b> {r.decisionComment}</div>}
          {r.status === 'Approved' && <div className="infobox">Approved by {r.decidedByName}, {fmtDateTime(r.decidedAt)}{r.decisionComment ? `: “${r.decisionComment}”` : ''}. These figures no longer change.</div>}
          {s.excludesRestricted && <p className="muted" style={{ fontSize: 12 }}>Restricted property records are left out of reports.</p>}
          <section className="card"><h3>Executive summary</h3>{r.summary ? <p style={{ whiteSpace: 'pre-wrap' }}>{r.summary}</p> : <Empty>Not written yet.</Empty>}
            <div className="tiles">
              {[['activeCampaigns', 'Active campaigns'], ['completed', 'Completed'], ['delayed', 'Delayed'], ['verifiedPublications', 'Verified publications'], ['tasksDone', 'Tasks done'], ['overdueNow', 'Overdue (at report time)'], ['pendingApprovals', 'Decisions waiting']]
                .map(([k, l]) => <div key={k} className="tile"><div className="k">{l}</div><div className="v">{t[k] ?? '—'}{cmp(k)}</div></div>)}
            </div>
            {!x.prior && <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>No report for the month before, so there is nothing to compare with.</p>}
          </section>
          <section className="card"><h3>Brand scorecard</h3>
            <DataTable empty="Nothing to show." rows={s.scorecard ?? []} rowKey={(b: J) => b.id} columns={[
              { label: 'Brand', render: (b: J) => b.name }, { label: 'Health', render: (b: J) => <Stage s={b.health} /> }, { label: 'Active', num: true, render: (b: J) => b.activeCampaigns },
              { label: 'Completed', num: true, render: (b: J) => b.completed }, { label: 'Verified posts', num: true, render: (b: J) => b.verifiedPublications }, { label: 'Tasks done', num: true, render: (b: J) => b.tasksDone },
              { label: 'On time', num: true, render: (b: J) => b.onTimePct == null ? unavailable : `${b.onTimePct}%` }, { label: 'Overdue', num: true, render: (b: J) => b.overdueNow },
              { label: 'Spend in month', render: (b: J) => monies(b.spend) }, { label: 'KPI vs target', render: (b: J) => <KpiCell k={b.kpi} /> },
            ]} />
            <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>On time = tasks done by their due date ÷ tasks done that had a due date. KPI: the brand’s approved objective, with results recorded within the month.</p>
          </section>
          {s.objectives && <section className="card"><h3>Objectives</h3>
            <DataTable empty="No approved objectives covered this month." rows={s.objectives} rowKey={(o: J) => o.objectiveId} columns={[
              { label: 'Measure', render: (o: J) => <b>{o.metric}</b> }, { label: 'For', render: (o: J) => o.label },
              { label: 'Result in month', num: true, render: (o: J) => o.actual == null ? unavailable : `${o.actual}${o.unit ? ` ${o.unit}` : ''}` },
              { label: 'Target', num: true, render: (o: J) => o.target == null ? '—' : `${o.target}${o.unit ? ` ${o.unit}` : ''}` },
              { label: 'Period', render: (o: J) => `${fmtDate(o.periodStart)} – ${fmtDate(o.periodEnd)}` }, { label: 'Source', render: (o: J) => o.source ?? <span className="muted">Nothing recorded</span> },
            ]} />
          </section>}
          <div className="cols2">
            <section className="card"><h3>Completed ({(s.completed ?? []).length})</h3>
              {!(s.completed ?? []).length ? <Empty>None this month.</Empty> : <ul className="mc-log">{s.completed.map((c: J, i: number) => (
                <li key={i}><a href={href(c.link)}><b>{c.name}</b></a><div style={{ fontSize: 13 }}>Target: {c.target ?? 'not set'} · Actual: {c.actual ?? 'unavailable'}</div>{c.lessons && <div className="muted" style={{ fontSize: 13 }}>{c.lessons}</div>}</li>
              ))}</ul>}
            </section>
            <section className="card"><h3>Delayed ({(s.delayed ?? []).length})</h3>
              {!(s.delayed ?? []).length ? <Empty>Nothing delayed.</Empty> : <ul className="mc-log">{s.delayed.map((c: J, i: number) => <li key={i}><a href={href(c.link)}>{c.name}</a> <Stage s={c.stage} /><div className="muted" style={{ fontSize: 13 }}>{c.reason}</div></li>)}</ul>}
            </section>
          </div>
          <div className="cols2">
            <section className="card"><h3>Channel results</h3>
              {!(s.platforms ?? []).length ? <Empty>No verified publications this month.</Empty> : <DataTable empty="Nothing to show." rows={s.platforms} rowKey={(c: J) => c.platform} columns={[
                { label: 'Channel', render: (c: J) => c.platform }, { label: 'Verified', num: true, render: (c: J) => c.verified }, { label: 'With results recorded', num: true, render: (c: J) => c.withResults }]} />}
            </section>
            <section className="card"><h3>Budget variance (to month end)</h3>
              {!(s.budget ?? []).length ? <Empty>No approved budgets in this month.</Empty> : <DataTable empty="Nothing to show." rows={s.budget} rowKey={(c: J) => c.link} columns={[
                { label: 'Campaign', render: (c: J) => <a href={href(c.link)}>{c.name}</a> }, { label: 'Budget', num: true, render: (c: J) => money(c.budgetCents, c.currency) },
                { label: 'Actual', num: true, render: (c: J) => <>{money(c.actualCents, c.currency)}{c.other.map((o: string) => <div key={o} className="muted" style={{ fontSize: 12 }}>+ {o}</div>)}</> },
                { label: 'Variance', num: true, render: (c: J) => money(c.varianceCents, c.currency) }]} />}
            </section>
          </div>
          <section className="card"><h3>Risks</h3>
            {r.risks && <p style={{ whiteSpace: 'pre-wrap' }}>{r.risks}</p>}
            {!(s.risks ?? []).length ? <Empty>No exceptions at report time.</Empty> : <ul className="mc-log">{s.risks.map((x2: J, i: number) => <li key={i}><Stage s={x2.level} /> {x2.brand}: {x2.reason} <span className="muted">· next: {x2.next}</span></li>)}</ul>}
          </section>
          <section className="card"><h3>Decisions required</h3>
            {r.decisions && <p style={{ whiteSpace: 'pre-wrap' }}>{r.decisions}</p>}
            {!(s.decisionsRequired ?? []).length ? <Empty>No approvals waiting at report time.</Empty> : <ul className="mc-log">{s.decisionsRequired.map((x2: J, i: number) => <li key={i}>{x2.title} <span className="muted">· waiting since {fmtDate(x2.since)}</span></li>)}</ul>}
          </section>
          <section className="card"><h3>Next month’s plan</h3>{r.nextPlan ? <p style={{ whiteSpace: 'pre-wrap' }}>{r.nextPlan}</p> : <Empty>Not written yet.</Empty>}</section>
          <section className="card"><h3>History</h3><HistoryList items={x.history} /></section>
          {modal === 'edit' && <FormModal title="Report commentary" onClose={() => setModal('')} initial={{ summary: r.summary, risks: r.risks, decisions: r.decisions, nextPlan: r.nextPlan }}
            fields={[{ k: 'summary', l: 'Executive summary', t: 'textarea', rows: 5, full: true }, { k: 'risks', l: 'Risks', t: 'textarea', rows: 3, full: true }, { k: 'decisions', l: 'Decisions required', t: 'textarea', rows: 3, full: true },
              { k: 'nextPlan', l: 'Next month’s plan', t: 'textarea', rows: 5, full: true, help: 'Priorities, deliverables and capacity for next month.' }]}
            onSubmit={async v => { await api.put(`/api/mcc/reports/${id}`, { summary: v.summary ?? '', risks: v.risks ?? '', decisions: v.decisions ?? '', nextPlan: v.nextPlan ?? '', rev: r.rev }); toast('Saved.'); d.reload(); }} />}
          {modal === 'decide' && <FormModal title={`Report for ${monthName(r.period)}`} onClose={() => setModal('')} initial={{ decision: 'Approved' }} submitLabel="Record decision"
            fields={[{ k: 'decision', l: 'Decision', t: 'select', blank: false, o: [['Approved', 'Approve'], ['Returned', 'Return for changes']] }, { k: 'comment', l: 'Comment', t: 'textarea', rows: 3, help: 'Required when returning.' }]}
            onSubmit={async v => { await api.post(`/api/mcc/reports/${id}/decide`, v); toast('Decision recorded.'); d.reload(); }} />}
        </>
      );
    }}</Loaded>
  );
}

export const REPORT_PAGES = ['mc-dashboard', 'mc-launches', 'mc-launch', 'mc-assets', 'mc-specialist', 'mc-workload', 'mc-budget', 'mc-reports', 'mc-report'];
