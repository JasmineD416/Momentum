import { useMemo, useState, type ReactNode } from 'react';
import { PUB_CLOSED, PUB_COUNTRIES, PUB_PRIORITIES, PUB_STATUS_NAMES } from '../../shared/constants';
import { api } from '../api';
import { DeleteRecord } from '../DeleteRecord';
import { businessToday, fmtDate, fmtDateTime, fmtMonth, money } from '../format';
import { go, href } from '../router';
import { isAdmin, useSession } from '../session';
import { Empty, FormModal, Loaded, PageHead, Pill, useLoad, useToast, type Field } from '../ui';

/** JD Publishing › Publishing Studio: dashboard, bookshelf, production tracker, action items, editorial desk, release calendar and published library. */

export type Ed = {
  listNo?: number | null;
  id: string; code: string; number: number; status: string; priority: string; ownerId: string | null; ownerName: string | null; assignedAt: string; dueDate: string;
  targetRelease: string; releaseDate: string; confirmNote: string; manuscriptRev: number; approvedFileId: string | null; latestFileId: string | null; latestFileName: string | null;
  latestFileLink: string | null; coverFileId: string | null; openTasks: number; authorFeedback: string | null; productionFeedback: string | null; lastActivityAt: string;
  versionId: string; versionCode: string; country: string; region: string; bookId: string; bookCode: string; title: string; sequence: number | null; legal: number;
  seriesId: string | null; seriesName: string | null; seriesCode: string | null; accent: string | null; archivedAt: string | null; rev: number;
  description: string; authorBio: string; keywords: string; categories: string; notes: string; previousEditionId: string | null; approvedAt: string | null;
  legalReviewerId: string | null; lawCurrentAsOf: string; lastReview: string; nextReview: string; updateRequired: number;
};
export type Meta = {
  access: 'full' | 'marketing'; canApprove: boolean; prefs: { emailMode: 'off' | 'instant' | 'digest'; reminderDays: number };
  settings?: { authorId: string | null; authorName: string; productionId: string | null; productionName: string; notifyFromEmail?: string };
  series?: { id: string; code: string; name: string; accent: string; archivedAt: string | null }[];
  books?: { id: string; code: string; title: string; seriesId: string | null; legal: number; sequence: number | null }[];
  people?: { id: string; name: string }[];
};

export const useMeta = () => useLoad(() => api.get<Meta>('/api/studio/meta'), []);
export const people = (m?: Meta): [string, string][] => (m?.people ?? []).map(p => [p.id, p.name]);
export const jurisdiction = (e: { country: string; region: string }) => (e.country ? [e.country, e.region].filter(Boolean).join(' / ') : 'General');
export const edLabel = (n: number) => `${n}${n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'} ed.`;
export const vLabel = (n?: number | null) => (n ? `V${String(n).padStart(2, '0')}` : '—');
export const Dot = ({ c }: { c?: string | null }) => <span className="ps-dot" style={{ background: c || 'var(--ps-silver)' }} aria-hidden="true" />;

const STATUS_CLS: Record<string, string> = {
  'To confirm': 'warn', 'In development': 'info', Published: 'ok', 'Revisions Requested': 'bad', 'Awaiting Author Review': 'pink', 'Final Approval Required': 'pink',
  'Approved for Publication': 'ok', 'Submitted to KDP': 'info', 'On Hold': '', Discontinued: '', Superseded: '',
};
export const StatusPill = ({ s }: { s: string }) => <Pill cls={`ps-st ${STATUS_CLS[s] ?? 'info'}`}>{s}</Pill>;
export const PriorityPill = ({ p }: { p: string }) => (p === 'Normal' ? <span className="muted">Normal</span> : <Pill cls={p === 'Urgent' ? 'bad' : p === 'High' ? 'warn' : ''}>{p}</Pill>);

const isDev = (s: string) => !['Published', 'To confirm', 'Discontinued', 'Superseded'].includes(s);
const isOpen = (e: Ed) => !PUB_CLOSED.includes(e.status);
const overdue = (e: Ed, today: string) => !!e.dueDate && e.dueDate < today && isOpen(e);

export function StudioHead({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  return <PageHead title={title} sub={sub} actions={actions} crumb={<>JD Publishing › <a href={href('studio')}>Publishing Studio</a></>} />;
}

function useEditions() {
  return useLoad(() => api.get<{ editions: Ed[]; today: string }>('/api/studio/editions'), []);
}

/* ---------------- Dashboard ---------------- */
export function StudioDashboard() {
  const meta = useMeta(), list = useEditions();
  const { me } = useSession();
  return (
    <>
      <StudioHead title="Publishing Studio" sub="From manuscript to marketplace: every book, edition and next action in one place." />
      <Loaded state={list}>{({ editions, today }) => {
        const s = meta.data?.settings;
        const tiles: [string, number, string][] = [
          ['Series', new Set(editions.map(e => e.seriesId ?? `book:${e.bookId}`)).size, 'shelf'],
          ['Titles / versions', new Set(editions.map(e => e.versionId)).size, 'shelf'],
          ['Editions', editions.length, 'tracker/all'],
          ['Published', editions.filter(e => e.status === 'Published').length, 'tracker/published'],
          ['In development', editions.filter(e => isDev(e.status)).length, 'tracker/development'],
          ['To confirm', editions.filter(e => e.status === 'To confirm').length, 'tracker/unknown'],
          [`Awaiting ${s?.authorName ?? 'author'}`, editions.filter(e => isOpen(e) && s?.authorId && e.ownerId === s.authorId).length, 'tracker/author'],
          [`Awaiting ${s?.productionId ? s.productionName : 'production'}`, editions.filter(e => isOpen(e) && s?.productionId && e.ownerId === s.productionId).length, 'tracker/production'],
          ['Ready to publish', editions.filter(e => e.status === 'Approved for Publication').length, 'tracker/ready'],
          ['Overdue', editions.filter(e => overdue(e, today)).length, 'tracker/overdue'],
        ];
        const bySeries = new Map<string, Ed[]>();
        for (const e of editions) bySeries.set(e.seriesName ?? 'Standalone books', [...(bySeries.get(e.seriesName ?? 'Standalone books') ?? []), e]);
        const soon = editions.filter(e => isOpen(e) && e.dueDate).sort((a, b) => a.dueDate.localeCompare(b.dueDate)).slice(0, 8);
        return (
          <>
            {!s?.productionId && isAdmin(me) && <div className="qcard ps-setup"><div className="lbl">Set up the Studio</div><p style={{ margin: '6px 0 0' }}>Choose who does production (formatting, files and KDP) so hand-offs go to the right person. <a href={href('studio-settings')}>Open Studio settings</a></p></div>}
            <div className="tiles ps-tiles">{tiles.map(([k, v, to]) => (
              <a key={k} className={`tile${k === 'Overdue' && v ? ' ps-alert' : ''}`} href={href(`studio-${to}`)}><div className="k">{k}</div><div className="v">{v}</div></a>
            ))}</div>
            <div className="ps-two">
              <section className="card">
                <h2>By series</h2>
                <div className="tblwrap"><table>
                  <thead><tr><th className="num">No.</th><th>Series</th><th className="num">Titles</th><th className="num">Versions</th><th className="num">Editions</th><th className="num">Published</th><th className="num">In development</th><th className="num">To confirm</th></tr></thead>
                  <tbody>{[...bySeries].map(([name, eds], i) => (
                    <tr key={name}><td className="num"><strong className="rowno">{i + 1}</strong></td><td><Dot c={eds[0].accent} /> {name}</td><td className="num">{new Set(eds.map(e => e.bookId)).size}</td><td className="num">{new Set(eds.map(e => e.versionId)).size}</td>
                      <td className="num">{eds.length}</td><td className="num">{eds.filter(e => e.status === 'Published').length}</td><td className="num">{eds.filter(e => isDev(e.status)).length}</td><td className="num">{eds.filter(e => e.status === 'To confirm').length}</td></tr>
                  ))}</tbody>
                </table></div>
              </section>
              <section className="card">
                <h2>Coming due</h2>
                {!soon.length ? <Empty>No due dates set yet. Set them on each edition (Edit details).</Empty> : (
                  <ul className="ps-list">{soon.map(e => (
                    <li key={e.id} className={overdue(e, today) ? 'late' : ''}><a href={href(`studio-book/${e.id}`)}><b>{e.code}</b> {e.title}</a>
                      <div className="muted">{e.status} · {e.ownerName ?? 'No owner'} · due {fmtDate(e.dueDate)}</div></li>
                  ))}</ul>
                )}
              </section>
            </div>
          </>
        );
      }}</Loaded>
    </>
  );
}

/* ---------------- Production tracker ---------------- */
type Sort = { key: string; dir: 1 | -1 };
const PRESETS: Record<string, string> = { all: 'All editions', published: 'Published', development: 'In development', unknown: 'To confirm', author: 'Awaiting author', production: 'Awaiting production', ready: 'Ready to publish', overdue: 'Overdue' };

export function StudioTracker({ preset = '' }: { preset?: string }) {
  const meta = useMeta(), list = useEditions(), toast = useToast();
  const [f, setF] = useState({ q: '', series: '', country: '', edition: '', status: '', owner: '', priority: '', overdue: preset === 'overdue', window: '' });
  const [sort, setSort] = useState<Sort>({ key: 'series', dir: 1 });
  const s = meta.data?.settings;
  const set = (k: keyof typeof f, v: string | boolean) => setF(x => ({ ...x, [k]: v }));
  const rows = useMemo(() => {
    if (!list.data) return [];
    const today = list.data.today, q = f.q.trim().toLowerCase();
    const horizon = f.window ? new Date(Date.parse(today) + Number(f.window) * 86400000).toISOString().slice(0, 10) : '';
    let out = list.data.editions.filter(e => {
      if (preset === 'published' && e.status !== 'Published') return false;
      if (preset === 'development' && !isDev(e.status)) return false;
      if (preset === 'unknown' && e.status !== 'To confirm') return false;
      if (preset === 'author' && !(isOpen(e) && e.ownerId === s?.authorId)) return false;
      if (preset === 'production' && !(isOpen(e) && s?.productionId && e.ownerId === s.productionId)) return false;
      if (preset === 'ready' && e.status !== 'Approved for Publication') return false;
      // Published, discontinued and superseded editions are hidden unless asked for or searched.
      if (!preset && !f.status && !q && !isOpen(e)) return false;
      if (f.status && e.status !== f.status) return false;
      if (f.series && (e.seriesId ?? '') !== f.series) return false;
      if (f.country && (f.country === '-' ? e.country : e.country !== f.country)) return false;
      if (f.edition && String(e.number) !== f.edition) return false;
      if (f.owner && (f.owner === '-' ? e.ownerId : e.ownerId !== f.owner)) return false;
      if (f.priority && e.priority !== f.priority) return false;
      if (f.overdue && !overdue(e, today)) return false;
      if (horizon && !(e.targetRelease && e.targetRelease >= today && e.targetRelease <= horizon)) return false;
      if (q && ![e.title, e.code, e.bookCode, e.versionCode, e.seriesName, e.status, e.ownerName].join(' ').toLowerCase().includes(q)) return false;
      return true;
    });
    const val = (e: Ed): string | number => ({
      series: `${e.seriesName ?? 'zz'} ${e.bookCode} ${e.country} ${e.number}`, title: e.title, id: e.code, jur: jurisdiction(e), edition: e.number, status: PUB_STATUS_NAMES.indexOf(e.status as never),
      priority: PUB_PRIORITIES.indexOf(e.priority as never), owner: e.ownerName ?? '~', assigned: e.assignedAt || '~', due: e.dueDate || '~', target: e.targetRelease || '~', tasks: e.openTasks, activity: e.lastActivityAt,
    } as Record<string, string | number>)[sort.key];
    out = [...out].sort((a, b) => { const x = val(a), y = val(b); return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * sort.dir; });
    return out;
  }, [list.data, f, sort, preset, s]);
  const th = (key: string, label: string, cls = '') => (
    <th className={cls} aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}>
      <button type="button" className="ps-sort" onClick={() => setSort(x => ({ key, dir: x.key === key ? (-x.dir as 1 | -1) : 1 }))}>{label}{sort.key === key ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}</button>
    </th>
  );
  const authorName = s?.authorName ?? 'Author', prodName = s?.productionId ? s.productionName : 'Production';
  return (
    <>
      <StudioHead title={preset ? `Production tracker: ${PRESETS[preset]?.replace('author', authorName).replace('production', prodName) ?? 'All'}` : 'Production tracker'}
        sub={preset ? <a href={href('studio-tracker')}>Back to open editions</a> : 'One row per edition. Published, discontinued and superseded editions are hidden unless you search or filter for them.'}
        actions={<button className="btn" onClick={() => api.download('/api/studio/export', `production-tracker-${businessToday()}.csv`).catch(e => toast((e as Error).message))}>Export CSV</button>} />
      <div className="ps-filters">
        <input type="search" placeholder="Search title or ID" aria-label="Search title or ID" value={f.q} onChange={e => set('q', e.target.value)} />
        <select aria-label="Series" value={f.series} onChange={e => set('series', e.target.value)}><option value="">All series</option>{meta.data?.series?.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
        <select aria-label="Country" value={f.country} onChange={e => set('country', e.target.value)}><option value="">Any jurisdiction</option><option value="-">General</option><option value="CA">Canada</option><option value="US">United States</option></select>
        <select aria-label="Edition" value={f.edition} onChange={e => set('edition', e.target.value)}><option value="">Any edition</option>{[1, 2, 3, 4].map(n => <option key={n} value={n}>{edLabel(n)}</option>)}</select>
        <select aria-label="Status" value={f.status} onChange={e => set('status', e.target.value)}><option value="">Open statuses</option>{PUB_STATUS_NAMES.map(x => <option key={x}>{x}</option>)}</select>
        <select aria-label="Action required by" value={f.owner} onChange={e => set('owner', e.target.value)}><option value="">Anyone</option><option value="-">No owner</option>{people(meta.data).map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select>
        <select aria-label="Priority" value={f.priority} onChange={e => set('priority', e.target.value)}><option value="">Any priority</option>{PUB_PRIORITIES.map(x => <option key={x}>{x}</option>)}</select>
        <select aria-label="Release window" value={f.window} onChange={e => set('window', e.target.value)}><option value="">Any release date</option><option value="30">Target in 30 days</option><option value="90">Target in 90 days</option><option value="365">Target this year</option></select>
        <label className="chk"><input type="checkbox" checked={f.overdue} onChange={e => set('overdue', e.target.checked)} /> Overdue</label>
      </div>
      <Loaded state={list}>{({ today }) => !rows.length ? <Empty>No editions match.</Empty> : (
        <div className="tblwrap ps-scroll"><table className="ps-table">
          <thead><tr>
            <th className="num pin0">No.</th>{th('series', 'Series / book', 'pin1')}{th('id', 'Edition ID', 'pin2')}{th('jur', 'Jurisdiction')}{th('edition', 'Ed.')}<th>MS</th>{th('status', 'Status')}{th('priority', 'Priority')}
            {th('owner', 'Action by')}{th('assigned', 'Assigned')}{th('due', 'Due')}{th('target', 'Target release')}<th>{prodName}’s feedback</th><th>{authorName}’s feedback</th>{th('tasks', 'Open tasks', 'num')}<th>Latest file</th>{th('activity', 'Last activity')}
          </tr></thead>
          <tbody>{rows.map(e => (
            <tr key={e.id} className={overdue(e, today) ? 'overdue' : ''}>
              <td className="num pin0" data-label="No."><strong className="rowno">{e.listNo ?? '—'}</strong></td>
              <td className="pin1" data-label="Book"><Dot c={e.accent} /> <a className="name" href={href(`studio-book/${e.id}`)}>{e.title}</a><div className="muted">{e.seriesName ?? 'Standalone'} · {e.bookCode}</div></td>
              <td className="pin2" data-label="Edition ID"><a href={href(`studio-book/${e.id}`)}>{e.code}</a></td>
              <td data-label="Jurisdiction">{jurisdiction(e)}</td>
              <td data-label="Edition">{edLabel(e.number)}</td>
              <td data-label="Manuscript">{vLabel(e.manuscriptRev)}{e.approvedFileId && <div><Pill cls="ok">Approved</Pill></div>}</td>
              <td data-label="Status"><StatusPill s={e.status} />{e.confirmNote && <div className="muted ps-small" title={e.confirmNote}>To confirm</div>}</td>
              <td data-label="Priority"><PriorityPill p={e.priority} /></td>
              <td data-label="Action by">{e.ownerName ?? <span className="muted">—</span>}</td>
              <td data-label="Assigned">{e.assignedAt ? fmtDate(e.assignedAt) : '—'}</td>
              <td data-label="Due">{e.dueDate ? fmtDate(e.dueDate) : '—'}</td>
              <td data-label="Target release">{e.targetRelease ? fmtDate(e.targetRelease) : '—'}</td>
              <td data-label={`${prodName}’s feedback`}><div className="ps-fb">{e.productionFeedback ?? <span className="muted">—</span>}</div></td>
              <td data-label={`${authorName}’s feedback`}><div className="ps-fb">{e.authorFeedback ?? <span className="muted">—</span>}</div></td>
              <td className="num" data-label="Open tasks">{e.openTasks || <span className="muted">0</span>}</td>
              <td data-label="Latest file">{e.latestFileId ? (e.latestFileLink && !e.latestFileName ? <a href={e.latestFileLink} target="_blank" rel="noreferrer noopener">{vLabel(e.manuscriptRev)} link ↗</a>
                : <a href={`/api/studio/files/${e.latestFileId}`} target="_blank" rel="noreferrer">{vLabel(e.manuscriptRev)}</a>) : <span className="muted">—</span>}</td>
              <td data-label="Last activity">{fmtDate(e.lastActivityAt)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}</Loaded>
    </>
  );
}

/* ---------------- Bookshelf ---------------- */
export function StudioShelf() {
  const meta = useMeta(), list = useEditions(), toast = useToast();
  const { me } = useSession();
  const [form, setForm] = useState<null | { kind: 'series' } | { kind: 'book'; seriesId?: string } | { kind: 'version'; bookId: string; title: string } | { kind: 'edition'; versionId: string; code: string } | { kind: 'book-edit'; book: Ed }>(null);
  const [showArchived, setShowArchived] = useState(false);
  const archived = useLoad(() => (showArchived ? api.get<{ editions: Ed[] }>('/api/studio/editions?archived=1') : Promise.resolve({ editions: [] as Ed[] })), [showArchived]);
  const reload = () => { list.reload(); meta.reload(); };
  const createStatuses = PUB_STATUS_NAMES.filter(s => !['Approved for Publication', 'Submitted to KDP', 'Published'].includes(s));
  return (
    <>
      <StudioHead title="The Bookshelf" sub="Every series, title, jurisdictional version and edition. Earlier editions are kept when a new one starts."
        actions={<><button className="btn" onClick={() => setForm({ kind: 'series' })}>Create series</button><button className="btn primary" onClick={() => setForm({ kind: 'book' })}>Create book</button></>} />
      <Loaded state={list}>{({ editions }) => {
        const groups: { id: string; name: string; accent: string | null; books: Map<string, Ed[]> }[] = [];
        for (const sr of meta.data?.series ?? []) groups.push({ id: sr.id, name: sr.name, accent: sr.accent, books: new Map() });
        const standalone = { id: '', name: 'Standalone books', accent: null, books: new Map<string, Ed[]>() };
        for (const e of editions) {
          const g = groups.find(x => x.id === e.seriesId) ?? standalone;
          g.books.set(e.bookId, [...(g.books.get(e.bookId) ?? []), e]);
        }
        if (standalone.books.size) groups.push(standalone);
        return groups.map(g => (
          <section key={g.id || 'standalone'} className="card ps-series" style={{ borderTopColor: g.accent || 'var(--ps-purple)' }}>
            <div className="ps-series-head"><h2><Dot c={g.accent} /> {g.name}</h2>{g.id && <div className="row"><button className="btn sm" onClick={() => setForm({ kind: 'book', seriesId: g.id })}>Add book</button><DeleteRecord type="series" id={g.id} onDone={reload} /></div>}</div>
            {!g.books.size && <Empty>No books in this series yet.</Empty>}
            {[...g.books.values()].map(eds => {
              const b = eds[0];
              const versions = new Map<string, Ed[]>();
              for (const e of eds) versions.set(e.versionId, [...(versions.get(e.versionId) ?? []), e]);
              const cover = eds.find(e => e.coverFileId)?.coverFileId;
              return (
                <details key={b.bookId} className="ps-book" open={eds.some(e => isOpen(e))}>
                  <summary>
                    {cover ? <img className="ps-thumb" src={`/api/studio/files/${cover}`} alt="" /> : <span className="ps-thumb ps-thumb-blank" style={{ background: b.accent || 'var(--ps-purple)' }}>{b.bookCode}</span>}
                    <span className="ps-book-t"><b>{b.title}</b><span className="muted">{b.bookCode} · {versions.size} version{versions.size === 1 ? '' : 's'} · {eds.length} edition{eds.length === 1 ? '' : 's'}</span></span>
                  </summary>
                  <div className="ps-versions">
                    {[...versions.values()].map(vs => (
                      <div key={vs[0].versionId} className="ps-version">
                        <div className="ps-version-h"><b>{vs[0].versionCode}</b> <span className="muted">{jurisdiction(vs[0])}</span>
                          <button className="btn sm ghost" onClick={() => setForm({ kind: 'edition', versionId: vs[0].versionId, code: vs[0].versionCode })}>New edition</button></div>
                        <ul>{vs.map(e => (
                          <li key={e.id}><a href={href(`studio-book/${e.id}`)}>{e.code}</a> · {edLabel(e.number)} <StatusPill s={e.status} />
                            {e.releaseDate && <span className="muted"> Released {fmtDate(e.releaseDate)}</span>}{e.ownerName && isOpen(e) && <span className="muted"> · next: {e.ownerName}</span>}</li>
                        ))}</ul>
                      </div>
                    ))}
                    <div className="row"><CoverButton editionId={eds.find(e => e.coverFileId)?.id ?? b.id} has={!!cover} onDone={reload} />
                      <button className="btn sm" onClick={() => setForm({ kind: 'version', bookId: b.bookId, title: b.title })}>Add jurisdictional version</button>
                      <button className="btn sm ghost" onClick={() => setForm({ kind: 'book-edit', book: b })}>Edit book</button></div>
                  </div>
                </details>
              );
            })}
          </section>
        ));
      }}</Loaded>
      {isAdmin(me) && <p><label className="chk"><input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} /> Show archived editions</label></p>}
      {showArchived && <Loaded state={archived}>{d => !d.editions.length ? <Empty>No archived editions.</Empty> : (
        <ul className="ps-list">{d.editions.map(e => <li key={e.id}><a href={href(`studio-book/${e.id}`)}>{e.code}</a> {e.title} <span className="muted">archived {fmtDate(e.archivedAt)}</span></li>)}</ul>
      )}</Loaded>}
      {form?.kind === 'series' && <FormModal title="Create series" size="narrow" onClose={() => setForm(null)}
        fields={[{ k: 'code', l: 'Series code', req: true, help: 'Short code used in book IDs, e.g. JDK.' }, { k: 'name', l: 'Series name', req: true, full: true }, { k: 'accent', l: 'Accent colour', help: 'Optional, e.g. #5b2a86.' }]}
        onSubmit={async v => { await api.post('/api/studio/series', v); toast('Series created.'); reload(); }} />}
      {form?.kind === 'book' && <FormModal title="Create book" onClose={() => setForm(null)}
        intro={<p className="note" style={{ marginTop: 0 }}>Creates the book, its first version and its first edition with a fresh checklist.</p>}
        initial={{ seriesId: form.seriesId ?? '', status: 'Concept / Planned', country: '' }}
        fields={[
          { k: 'seriesId', l: 'Series', t: 'select', blank: 'None (standalone book)', o: (meta.data?.series ?? []).map(x => [x.id, x.name] as [string, string]) },
          { k: 'code', l: 'Book ID', req: true, help: 'e.g. JDK-006. An internal ID, not an ISBN.' }, { k: 'title', l: 'Title', req: true, full: true },
          { k: 'sequence', l: 'Number in series', t: 'number' }, { k: 'country', l: 'Jurisdiction', t: 'select', blank: false, o: PUB_COUNTRIES.map(c => [c[0], c[1]] as [string, string]) },
          { k: 'region', l: 'Province / state', help: 'Optional 2-letter code, only if the book covers one.', when: v => !!v.country },
          { k: 'status', l: 'Starting status', t: 'select', blank: false, o: createStatuses }, { k: 'legal', l: 'Legal publication', t: 'check', cl: 'Track legal review dates' },
        ]}
        onSubmit={async v => {
          const r = await api.post<{ editionId: string }>('/api/studio/books', { ...v, seriesId: v.seriesId || null, sequence: v.sequence ? Number(v.sequence) : null, legal: !!v.legal, region: v.region ?? '' });
          toast('Book created.'); go(`studio-book/${r.editionId}`);
        }} />}
      {form?.kind === 'version' && <FormModal title={`Add a jurisdictional version: ${form.title}`} size="narrow" onClose={() => setForm(null)}
        intro={<p className="note" style={{ marginTop: 0 }}>A separate record with its own first edition, files and workflow. Reusable details (description, keywords) are copied; the existing versions are not changed.</p>}
        initial={{ country: 'US', status: 'In development' }}
        fields={[{ k: 'country', l: 'Country', t: 'select', blank: false, o: [['CA', 'Canada'], ['US', 'United States']] }, { k: 'region', l: 'Province / state', help: 'Optional 2-letter code.' },
          { k: 'status', l: 'Starting status', t: 'select', blank: false, o: createStatuses }]}
        onSubmit={async v => { const r = await api.post<{ editionId: string }>(`/api/studio/books/${form.bookId}/versions`, { ...v, region: v.region ?? '' }); toast('Version created.'); go(`studio-book/${r.editionId}`); }} />}
      {form?.kind === 'edition' && <FormModal title={`New edition of ${form.code}`} size="narrow" onClose={() => setForm(null)}
        intro={<p className="note" style={{ marginTop: 0 }}>Starts a fresh workflow, approval and checklist. Earlier editions keep their files, feedback and listings, and can stay live.</p>}
        initial={{ status: 'Concept / Planned' }} fields={[{ k: 'status', l: 'Starting status', t: 'select', blank: false, o: createStatuses }]}
        onSubmit={async v => { const r = await api.post<{ id: string }>(`/api/studio/versions/${form.versionId}/editions`, v); toast('New edition created.'); go(`studio-book/${r.id}`); }} />}
      {form?.kind === 'book-edit' && <FormModal title={`Edit book: ${form.book.bookCode}`} size="narrow" onClose={() => setForm(null)}
        note={<DeleteRecord type="book" id={form.book.bookId} onDone={() => { setForm(null); reload(); }} />}
        initial={{ title: form.book.title, sequence: form.book.sequence ?? '', legal: !!form.book.legal, seriesId: form.book.seriesId ?? '' }}
        fields={[{ k: 'title', l: 'Title', req: true, full: true }, { k: 'seriesId', l: 'Series', t: 'select', blank: 'None (standalone)', o: (meta.data?.series ?? []).map(x => [x.id, x.name] as [string, string]) },
          { k: 'sequence', l: 'Number in series', t: 'number' }, { k: 'legal', l: 'Legal publication', t: 'check', cl: 'Track legal review dates' }]}
        onSubmit={async v => { await api.patch(`/api/studio/books/${form.book.bookId}`, { title: v.title, seriesId: v.seriesId || null, sequence: v.sequence ? Number(v.sequence) : null, legal: !!v.legal }); toast('Book saved.'); reload(); }} />}
    </>
  );
}

/* ---------------- My action items ---------------- */
type Notice = { id: string; editionId: string | null; kind: string; title: string; detail: string; link: string; createdAt: string; readAt: string | null };
type Actions = {
  editions: { id: string; code: string; status: string; priority: string; dueDate: string; assignedAt: string; title: string; accent: string | null; latestFileId: string | null; latestRevision: number | null }[];
  tasks: { id: string; editionId: string; body: string; dueDate: string; priority: string; createdAt: string; authorName: string; code: string; title: string; accent: string | null; fileRevision: number | null }[];
  checklist: { id: string; editionId: string; item: string; format: string; code: string; title: string; dueDate: string }[];
  notices: Notice[]; today: string;
};
export function StudioActions() {
  const data = useLoad(() => api.get<Actions>('/api/studio/actions'), []), meta = useMeta(), toast = useToast();
  const [prefs, setPrefs] = useState(false);
  const markRead = async (ids?: string[]) => { await api.post('/api/studio/notices/read', ids ? { ids } : {}); data.reload(); window.dispatchEvent(new Event('momentum:studio')); };
  return (
    <>
      <StudioHead title="My action items" sub="Only what’s waiting on you, overdue first." actions={<button className="btn" onClick={() => setPrefs(true)}>Notification settings</button>} />
      <Loaded state={data}>{d => {
        type Item = { key: string; due: string; node: ReactNode };
        const items: Item[] = [
          ...d.editions.map(e => ({ key: `e${e.id}`, due: e.dueDate, node: <><Dot c={e.accent} /> <a href={href(`studio-book/${e.id}`)}><b>{e.code}</b> {e.title}</a> <StatusPill s={e.status} />
            <div className="muted">Next action is yours{e.assignedAt ? ` since ${fmtDate(e.assignedAt)}` : ''}{e.latestFileId ? <> · latest file <a href={`/api/studio/files/${e.latestFileId}`} target="_blank" rel="noreferrer">{vLabel(e.latestRevision)}</a></> : ''}</div></> })),
          ...d.tasks.map(t => ({ key: `t${t.id}`, due: t.dueDate, node: <><Dot c={t.accent} /> <Pill cls="bad">Revision</Pill> <a href={href(`studio-book/${t.editionId}/files`)}><b>{t.code}</b> {t.title}</a>
            <div className="ps-fb">{t.body}</div><div className="muted">From {t.authorName}{t.fileRevision ? ` on ${vLabel(t.fileRevision)}` : ''} · {fmtDateTime(t.createdAt)}</div></> })),
          ...d.checklist.map(k => ({ key: `k${k.id}`, due: k.dueDate, node: <><Pill>Checklist</Pill> <a href={href(`studio-book/${k.editionId}/checklist`)}><b>{k.code}</b> {k.title}</a><div className="muted">{k.item}{k.format ? ` (${k.format})` : ''}</div></> })),
        ].sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));
        const unread = d.notices.filter(n => !n.readAt).length;
        return (
          <div className="ps-two">
            <section className="card">
              <h2>Open actions ({items.length})</h2>
              {!items.length ? <Empty>Nothing is waiting on you.</Empty> : <ul className="ps-list">{items.map(i => (
                <li key={i.key} className={i.due && i.due < d.today ? 'late' : ''}>{i.node}{i.due && <div className={i.due < d.today ? 'err' : 'muted'}>{i.due < d.today ? 'Overdue: ' : 'Due '}{fmtDate(i.due)}</div>}</li>
              ))}</ul>}
            </section>
            <section className="card">
              <div className="ps-series-head"><h2>Notifications{unread ? ` (${unread} new)` : ''}</h2>{unread > 0 && <button className="btn sm" onClick={() => markRead()}>Mark all read</button>}</div>
              {!d.notices.length ? <Empty>No notifications yet.</Empty> : <ul className="ps-list">{d.notices.map(n => (
                <li key={n.id} className={n.readAt ? 'read' : 'unread'}>
                  <a href={href(n.link)} onClick={() => { if (!n.readAt) void markRead([n.id]); }}><b>{n.kind}</b>: {n.title}</a>
                  <div className="muted">{n.detail ? `${n.detail} · ` : ''}{fmtDateTime(n.createdAt)}{' '}
                    <button type="button" className="linkish" onClick={() => api.post('/api/studio/notices/read', { ids: [n.id], unread: !n.readAt }).then(() => { data.reload(); window.dispatchEvent(new Event('momentum:studio')); })}>{n.readAt ? 'Mark unread' : 'Mark read'}</button></div>
                </li>
              ))}</ul>}
            </section>
          </div>
        );
      }}</Loaded>
      {prefs && meta.data && <FormModal title="Notification settings" size="narrow" onClose={() => setPrefs(false)} initial={meta.data.prefs}
        intro={<p className="note" style={{ marginTop: 0 }}>Notifications always appear here and in your attention centre. Emails never include manuscript text or feedback, only the book and a link.</p>}
        fields={[{ k: 'emailMode', l: 'Email me', t: 'select', blank: false, full: true, o: [['off', 'Never (in Momentum only)'], ['instant', 'Right away, one email per notification'], ['digest', 'A daily summary (after 8 a.m.)']] },
          { k: 'reminderDays', l: 'Remind me this many days before a deadline', t: 'number', full: true }]}
        onSubmit={async v => { await api.put('/api/studio/prefs', { emailMode: v.emailMode, reminderDays: Math.max(0, Math.min(30, Number(v.reminderDays) || 0)) }); toast('Notification settings saved.'); meta.reload(); }} />}
    </>
  );
}

/* ---------------- Editorial desk ---------------- */
type DeskItem = { id: string; editionId: string; kind: 'comment' | 'revision'; body: string; dueDate: string; priority: string; createdAt: string; resolvedAt: string | null; resolution: string;
  editedAt: string | null; authorName: string; assigneeName: string | null; fileRevision: number | null; code: string; title: string; accent: string | null; replies: number };
export function StudioDesk() {
  const [open, setOpen] = useState(true);
  const data = useLoad(() => api.get<{ feedback: DeskItem[] }>(`/api/studio/desk${open ? '?open=1' : ''}`), [open]);
  return (
    <>
      <StudioHead title="Editorial desk" sub="Feedback and revision requests across every edition, newest first. Open a book to reply, resolve or attach files." />
      <div className="tabs"><button type="button" className={open ? 'on' : ''} aria-pressed={open} onClick={() => setOpen(true)}>Unresolved</button><button type="button" className={!open ? 'on' : ''} aria-pressed={!open} onClick={() => setOpen(false)}>All</button></div>
      <Loaded state={data}>{d => !d.feedback.length ? <Empty>{open ? 'No unresolved feedback.' : 'No feedback yet.'}</Empty> : (
        <ul className="ps-thread">{d.feedback.map(f => (
          <li key={f.id} className={`ps-msg${f.resolvedAt ? ' resolved' : ''}`}>
            <div className="ps-msg-h"><Dot c={f.accent} /> <a href={href(`studio-book/${f.editionId}/files`)}><b>{f.code}</b> {f.title}</a>
              {f.kind === 'revision' && <Pill cls="bad">Revision request</Pill>} {f.resolvedAt ? <Pill cls="ok">Resolved</Pill> : <Pill cls="warn">Open</Pill>}</div>
            <div className="ps-body">{f.body}</div>
            <div className="muted">{f.authorName} · {fmtDateTime(f.createdAt)}{f.fileRevision ? ` · on ${vLabel(f.fileRevision)}` : ''}{f.assigneeName ? ` · for ${f.assigneeName}` : ''}{f.dueDate ? ` · due ${fmtDate(f.dueDate)}` : ''}{f.replies ? ` · ${f.replies} repl${f.replies === 1 ? 'y' : 'ies'}` : ''}{f.editedAt ? ' · edited' : ''}</div>
            {f.resolution && <div className="muted">Resolution: {f.resolution}</div>}
          </li>
        ))}</ul>
      )}</Loaded>
    </>
  );
}

/* ---------------- Release calendar ---------------- */
type CalEntry = { id: string; code: string; status: string; title: string; seriesName: string | null; accent: string | null; kind: 'Target' | 'Released'; date: string; targetRelease: string; releaseDate: string; rev: number };
export function StudioCalendar() {
  const meta = useMeta(), toast = useToast();
  const data = useLoad(() => api.get<{ entries: CalEntry[]; history: { at: string; detail: string; actorName: string | null; code: string }[] }>('/api/studio/calendar'), []);
  const [editing, setEditing] = useState<CalEntry | null>(null);
  const full = meta.data?.access === 'full';
  return (
    <>
      <StudioHead title="Release calendar" sub="Target dates and actual releases, shown separately. Date changes are kept in each edition’s activity." />
      <Loaded state={data}>{d => {
        const months = new Map<string, CalEntry[]>();
        for (const e of d.entries) months.set(e.date.slice(0, 7), [...(months.get(e.date.slice(0, 7)) ?? []), e]);
        return (
          <>
            {!d.entries.length ? <Empty>No target or release dates yet. {full ? 'Add them on each edition (Edit details), or here once an edition has one.' : ''}</Empty> : [...months].map(([m, es]) => (
              <section key={m} className="card"><h2>{fmtMonth(m)}</h2>
                <ul className="ps-list">{es.map(e => (
                  <li key={`${e.id}-${e.kind}`}><Pill cls={e.kind === 'Released' ? 'ok' : 'info'}>{e.kind}</Pill> <b>{fmtDate(e.date)}</b> · <Dot c={e.accent} /> {full ? <a href={href(`studio-book/${e.id}`)}>{e.code}</a> : e.code} {e.title}
                    <span className="muted"> · {e.status}</span>{full && <> <button type="button" className="linkish" onClick={() => setEditing(e)}>Change dates</button></>}</li>
                ))}</ul>
              </section>
            ))}
            {full && d.history.length > 0 && <section className="card"><h2>Recent date changes</h2><ul className="ps-list">{d.history.map((h, i) => <li key={i}><b>{h.code}</b> {h.detail}<div className="muted">{h.actorName ?? 'System'} · {fmtDateTime(h.at)}</div></li>)}</ul></section>}
          </>
        );
      }}</Loaded>
      {editing && <FormModal title={`Release dates: ${editing.code}`} size="narrow" onClose={() => setEditing(null)} initial={{ targetRelease: editing.targetRelease, releaseDate: editing.releaseDate }}
        fields={[{ k: 'targetRelease', l: 'Target release', t: 'date' }, { k: 'releaseDate', l: 'Actual release', t: 'date' }]}
        onSubmit={async v => { await api.post(`/api/studio/editions/${editing.id}/dates`, { rev: editing.rev, targetRelease: v.targetRelease || '', releaseDate: v.releaseDate || '' }); toast('Dates saved.'); data.reload(); }} />}
    </>
  );
}

/* ---------------- Published library ---------------- */
type LibEd = { id: string; code: string; number: number; status: string; releaseDate: string; description: string; country: string; region: string; bookCode: string; title: string; seriesName: string | null; accent: string | null; coverFileId: string | null;
  formats: { id: string; format: string; isbn: string; asin: string; marketplace: string; priceCents: number | null; currency: string; publishedOn: string; url: string; status: string }[];
  promo: { id: string; fileName: string; link: string; note: string }[]; otherEditions: { id: string; code: string; number: number; status: string; releaseDate: string }[] };
export function StudioLibrary() {
  const data = useLoad(() => api.get<{ editions: LibEd[] }>('/api/studio/library'), []), meta = useMeta();
  const [q, setQ] = useState('');
  const full = meta.data?.access === 'full';
  return (
    <>
      <StudioHead title="Published library" sub="Released editions with their formats, identifiers and Amazon links. Earlier editions stay listed." />
      <div className="toolbar"><input type="search" placeholder="Search title, ID, ISBN or ASIN" aria-label="Search the library" value={q} onChange={e => setQ(e.target.value)} /></div>
      <Loaded state={data}>{d => {
        const t = q.trim().toLowerCase();
        const shown = d.editions.filter(e => !t || [e.title, e.code, e.bookCode, e.seriesName, ...e.formats.flatMap(f => [f.isbn, f.asin])].join(' ').toLowerCase().includes(t));
        return !shown.length ? <Empty>{d.editions.length ? 'Nothing matches.' : 'Nothing published yet.'}</Empty> : (
          <div className="ps-lib">{shown.map(e => (
            <article key={e.id} className="card ps-libcard" style={{ borderTopColor: e.accent || 'var(--ps-purple)' }}>
              {e.coverFileId ? <img className="ps-cover" src={`/api/studio/files/${e.coverFileId}`} alt={`Cover of ${e.title}`} /> : <div className="ps-cover ps-thumb-blank" style={{ background: e.accent || 'var(--ps-purple)' }}>{e.bookCode}</div>}
              <div>
                <h3>{full ? <a href={href(`studio-book/${e.id}`)}>{e.title}</a> : e.title}</h3>
                <div className="muted">{e.seriesName ?? 'Standalone'} · {e.code} · {edLabel(e.number)} · {jurisdiction(e)}</div>
                <div>{e.releaseDate ? <>Released {fmtDate(e.releaseDate)}</> : <span className="muted">Release date not recorded</span>} <StatusPill s={e.status} /></div>
                {e.formats.length ? <ul className="ps-formats">{e.formats.map(f => (
                  <li key={f.id}><b>{f.format}</b> <span className="muted">{f.marketplace}</span> {f.status !== 'Live' && <Pill cls="warn">{f.status}</Pill>}
                    {f.isbn && <> · ISBN {f.isbn}</>}{f.asin && <> · ASIN {f.asin}</>}{f.priceCents != null && <> · {money(f.priceCents, f.currency)}</>}{f.url && <> · <a href={f.url} target="_blank" rel="noreferrer noopener">Amazon ↗</a></>}</li>
                ))}</ul> : <p className="muted">No formats recorded yet{full ? ' (add them on KDP Details)' : ''}.</p>}
                {e.otherEditions.length > 0 && <div className="muted">Other editions: {e.otherEditions.map(o => `${edLabel(o.number)} (${o.status}${o.releaseDate ? `, ${fmtDate(o.releaseDate)}` : ''})`).join('; ')}</div>}
                {e.promo.length > 0 && <div>Promotional files: {e.promo.map(p => p.link && !p.fileName ? <a key={p.id} href={p.link} target="_blank" rel="noreferrer noopener">{p.note || 'link'} ↗ </a> : <a key={p.id} href={`/api/studio/files/${p.id}?download=1`}>{p.fileName} </a>)}</div>}
              </div>
            </article>
          ))}</div>
        );
      }}</Loaded>
    </>
  );
}

/* ---------------- Settings ---------------- */
export function StudioSettings() {
  const meta = useMeta(), toast = useToast();
  const fields: Field[] = [
    { k: 'authorId', l: 'Author and final approver', t: 'select', blank: 'The Owner', full: true, o: people(meta.data), help: 'Content and legal review, final approval. Work at “Awaiting Author Review” and similar statuses goes to them.' },
    { k: 'productionId', l: 'Production editor', t: 'select', full: true, o: people(meta.data), help: 'Formatting, file uploads, covers and KDP submission. Hand-offs to production go to them.' },
    { k: 'notifyFromEmail', l: 'Send notification emails from', t: 'email', full: true, help: 'An address on a domain set up for sending (as in Email lists). Leave empty to keep notifications in Momentum only.' },
  ];
  return (
    <>
      <StudioHead title="Studio settings" sub="Who the Studio hands work to. Only administrators change these; access itself is granted in People and access (JD Publishing division)." />
      <Loaded state={meta}>{m => (
        <section className="card">
          <p style={{ marginTop: 0 }}>Author: <b>{m.settings?.authorName}</b>. Production editor: <b>{m.settings?.productionId ? m.settings.productionName : 'not set'}</b>. Notification emails from: <b>{m.settings?.notifyFromEmail || 'not set'}</b>.</p>
          <EditSettings fields={fields} initial={{ authorId: m.settings?.authorId ?? '', productionId: m.settings?.productionId ?? '', notifyFromEmail: m.settings?.notifyFromEmail ?? '' }}
            onSaved={() => { toast('Studio settings saved.'); meta.reload(); }} />
          <p className="note">People with only the Marketing division see the published library, the release calendar and approved promotional files. Unpublished manuscripts stay private to JD Publishing.</p>
        </section>
      )}</Loaded>
    </>
  );
}
function EditSettings({ fields, initial, onSaved }: { fields: Field[]; initial: Record<string, string>; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  return <>{<button className="btn primary" onClick={() => setOpen(true)}>Change settings</button>}
    {open && <FormModal title="Studio settings" fields={fields} initial={initial} onClose={() => setOpen(false)}
      onSubmit={async v => { await api.put('/api/studio/settings', { authorId: v.authorId || null, productionId: v.productionId || null, notifyFromEmail: v.notifyFromEmail || '' }); onSaved(); }} />}</>;
}


/** Upload a cover image for an edition. It becomes the book's icon on the bookshelf and its cover on the book page. */
export function CoverButton({ editionId, has, onDone }: { editionId: string; has: boolean; onDone: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <label className={`btn sm${busy ? ' disabled' : ''}`} title="A PNG, JPEG or WebP image of the front cover">
      {busy ? 'Uploading…' : has ? 'Change cover' : 'Upload cover'}
      <input type="file" accept="image/png,image/jpeg,image/webp" hidden disabled={busy} onChange={async ev => {
        const file = ev.target.files?.[0];
        ev.target.value = '';
        if (!file) return;
        if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { toast('Choose a PNG, JPEG or WebP image.'); return; }
        setBusy(true);
        try { await api.upload(`/api/studio/editions/${editionId}/files?category=cover&send=`, file); toast('Cover uploaded.'); onDone(); }
        catch (x) { toast((x as Error).message); }
        finally { setBusy(false); }
      }} />
    </label>
  );
}
