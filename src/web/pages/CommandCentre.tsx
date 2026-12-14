import { useMemo, useRef, useState, type ReactNode } from 'react';
import {
  MATRIX_LABEL, MC_BRAND_STATUSES, MC_CATEGORIES, MC_CHANNEL_STATUSES, MC_LINK_RELATIONS, MC_PLATFORMS, MC_PRIORITIES, MC_ROLES, MC_SOCIALPILOT, ROLE_HELP, type McRole,
} from '../../shared/mcc';
import { api } from '../api';
import { DeleteRecord } from '../DeleteRecord';
import { fmtDate, fmtDateTime } from '../format';
import { go, href } from '../router';
import { Confirm, DataTable, DefList, Empty, FormModal, Loaded, Modal, PageHead, Pill, Status, useLoad, useToast, type Field, type Values } from '../ui';
import { BrandWork } from './Reporting';

/* Marketing Command Centre, Phase 1: brand directory, channel matrix, channel inventory and marketing roles. */

type Me = { role: McRole; scope: string[]; seeRestricted: boolean; canEditBrands: boolean; canImport: boolean; canManageRoles: boolean; people: { id: string; name: string }[] };
type Brand = {
  number?: number | null; id: string; parentId: string | null; name: string; category: string; status: string; priority: string; mandate: string; legalEntity: string; markets: string;
  practiceAreas: string[]; ownerId: string | null; ownerName?: string; objectives: string; tagline: string; guidelines: string; launchDate: string; toConfirm: string;
  restricted: boolean; legacyBrand: string; sort: number; rev: number; path: string; channelCount?: number; archivedAt: string | null; updatedAt: string;
};
type Channel = { number?: number | null;
  id: string; platform: string; accountName: string; handle: string; url: string; externalId: string; ownerId: string | null; ownerName?: string; backupOwnerId: string | null;
  backupOwnerName?: string; custodian: string; passwordLocation: string; status: string; verifiedAt: string | null; launchDate: string; audience: string; cadence: string;
  timezone: string; socialpilot: string; lastPublished: string; nextScheduled: string; followers: number | null; engagement: string; metricDate: string; notes: string;
  rev: number; brandIds: string[]; brands: { id: string; path: string }[]; shared: boolean; unverified: boolean; canEdit: boolean; brandCadence?: string;
};
type History = { id: string; at: string; actorName: string | null; action: string; changes: Record<string, [unknown, unknown]> };

const useMcMe = () => useLoad(() => api.get<Me>('/api/mcc/me'), []);
const chName = (c: Pick<Channel, 'accountName' | 'handle' | 'url'>) => c.accountName || c.handle || c.url;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const crumb = (label: string, path: string) => <a href={href(path)}>{label}</a>;

/** Order brands as a tree: each brand followed by its sub-brands, with its depth. */
function treeOrder<T extends { id: string; parentId: string | null }>(list: T[]) {
  const kids = new Map<string | null, T[]>();
  for (const b of list) kids.set(b.parentId && list.some(x => x.id === b.parentId) ? b.parentId : null, [...(kids.get(b.parentId && list.some(x => x.id === b.parentId) ? b.parentId : null) ?? []), b]);
  const out: (T & { depth: number; hasKids: boolean })[] = [];
  const walk = (p: string | null, depth: number) => { for (const b of kids.get(p) ?? []) { out.push({ ...b, depth, hasKids: !!kids.get(b.id)?.length }); walk(b.id, depth + 1); } };
  walk(null, 0);
  return out;
}

const FIELD_LABEL: Record<string, string> = {
  parent_id: 'Parent', name: 'Name', category: 'Category', status: 'Status', priority: 'Priority', mandate: 'Mandate', legal_entity: 'Legal entity', markets: 'Markets',
  practice_areas: 'Practice areas', owner_id: 'Owner', objectives: 'Objectives', tagline: 'Tagline', guidelines: 'Guidelines', launch_date: 'Launch date',
  to_confirm: 'To confirm', restricted: 'Restricted', legacy_brand: 'Older brand name', sort: 'Order', platform: 'Platform', account_name: 'Account name', handle: 'Handle',
  url: 'Web address', external_id: 'Platform ID', backup_owner_id: 'Backup owner', custodian: 'Custodian', password_location: 'Password location', audience: 'Audience',
  cadence: 'Cadence', timezone: 'Time zone', socialpilot: 'SocialPilot', last_published: 'Last published', next_scheduled: 'Next scheduled', followers: 'Followers',
  engagement: 'Engagement', metric_date: 'Follower count date', notes: 'Notes', verified_at: 'Verified', role: 'Role', brands: 'Brands',
};
const show = (v: unknown) => (v === null || v === undefined || v === '' ? '(blank)' : String(v).length > 80 ? String(v).slice(0, 80) + '…' : String(v));

function HistoryList({ items }: { items: History[] }) {
  if (!items.length) return <Empty>No changes recorded yet.</Empty>;
  return (
    <ul className="mc-hist">{items.map(h => (
      <li key={h.id}>
        <div><b>{h.action}</b> <span className="muted">· {h.actorName ?? 'System'} · {fmtDateTime(h.at)}</span></div>
        {Object.keys(h.changes).length > 0 && <ul>{Object.entries(h.changes).map(([k, [a, b]]) => <li key={k}>{FIELD_LABEL[k] ?? k}: {show(a)} → {show(b)}</li>)}</ul>}
      </li>
    ))}</ul>
  );
}

/* ---------------- Brand form ---------------- */

function brandFields(me: Me, brands: Brand[], self?: Brand): Field[] {
  const below = new Set<string>();
  if (self) { below.add(self.id); let grew = true; while (grew) { grew = false; for (const b of brands) if (b.parentId && below.has(b.parentId) && !below.has(b.id)) { below.add(b.id); grew = true; } } }
  return [
    { k: 'name', l: 'Name', req: true },
    { k: 'parentId', l: 'Sits under', t: 'select', blank: 'Nothing (a primary brand)', o: treeOrder(brands).filter(b => !below.has(b.id) && b.status !== 'Archived').map(b => [b.id, b.path] as [string, string]) },
    { k: 'category', l: 'Category', t: 'select', o: MC_CATEGORIES, blank: false, req: true },
    { k: 'status', l: 'Status', t: 'select', o: self ? MC_BRAND_STATUSES : MC_BRAND_STATUSES.filter(s => s !== 'Archived'), blank: false },
    { k: 'priority', l: 'Priority', t: 'select', o: MC_PRIORITIES, blank: false },
    { k: 'ownerId', l: 'Owner', t: 'select', o: me.people.map(p => [p.id, p.name] as [string, string]), blank: 'Not assigned' },
    { k: 'mandate', l: 'Mandate', t: 'textarea', rows: 2 },
    { k: 'markets', l: 'Markets' },
    { k: 'launchDate', l: 'Launch date', t: 'date' },
    { k: 'practiceAreasText', l: 'Practice areas authorized for marketing', t: 'textarea', rows: 2, help: 'Legal jurisdictions only. One per line. Leave empty until authorized.' },
    { k: 'tagline', l: 'Tagline' },
    { k: 'legalEntity', l: 'Legal entity', help: 'Only once verified.' },
    { k: 'objectives', l: 'Objectives', t: 'textarea', rows: 2 },
    { k: 'guidelines', l: 'Brand guidelines', t: 'textarea', rows: 3 },
    { k: 'toConfirm', l: 'Still to confirm', t: 'textarea', rows: 2, help: 'Anything not yet confirmed. Shown as a reminder; never treated as fact.' },
    { k: 'legacyBrand', l: 'Older brand name', help: 'The name on campaigns, tasks and expenses recorded before the Command Centre, e.g. “JD Law”.' },
    { k: 'sort', l: 'Order among its siblings', t: 'number' },
    ...(me.role === 'Executive' ? [{ k: 'restricted', l: 'Restricted', t: 'check', cl: 'Only the executive and Properties staff see this brand and everything below it' } as Field] : []),
  ];
}
const brandPayload = (v: Values) => ({
  ...v, parentId: v.parentId || null, ownerId: v.ownerId || null, sort: Number(v.sort) || 0, restricted: !!v.restricted,
  practiceAreas: String(v.practiceAreasText ?? '').split(/\n|;/).map(s => s.trim()).filter(Boolean),
});

function BrandForm({ me, brands, brand, parentId, onClose, onDone, onDeleted }: { me: Me; brands: Brand[]; brand?: Brand; parentId?: string; onClose: () => void; onDone: (id?: string) => void; onDeleted?: () => void }) {
  const toast = useToast();
  const initial = brand ? { ...brand, practiceAreasText: brand.practiceAreas.join('\n') } : { parentId: parentId ?? '', category: parentId ? 'Program' : 'Brand', status: 'Planned', priority: 'Normal', sort: 0 };
  return (
    <FormModal title={brand ? `Edit ${brand.name}` : 'Add a brand or sub-brand'} fields={brandFields(me, brands, brand)} initial={initial}
      note={<>Add only what is confirmed. Put anything unconfirmed under “Still to confirm”.{brand && <> <DeleteRecord type="brand" id={brand.id} onDone={() => { onClose(); (onDeleted ?? onDone)(); }} /></>}</>}
      onClose={onClose} onSubmit={async v => {
        if (brand) { await api.put(`/api/mcc/brands/${brand.id}`, { ...brandPayload(v), rev: brand.rev }); toast('Brand saved.'); onDone(); }
        else { const r = await api.post<{ id: string }>('/api/mcc/brands', brandPayload(v)); toast('Brand added.'); onDone(r.id); }
      }} />
  );
}

/* ---------------- Brand directory ---------------- */

export function BrandDirectory() {
  const me = useMcMe();
  const d = useLoad(() => api.get<{ brands: Brand[] }>('/api/mcc/brands'), []);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [showArchived, setShowArchived] = useState(false);
  const [adding, setAdding] = useState(false);
  return (
    <>
      <PageHead title="Brand directory" sub="Every brand, sub-brand, series, program, market and initiative in the approved portfolio. This is for marketing management, not a statement of legal ownership."
        crumb="Marketing Command Centre" actions={<>
          <MarketingSearch />
          {me.data?.canEditBrands && <button className="btn primary" onClick={() => setAdding(true)}>Add brand</button>}
        </>} />
      <Loaded state={d}>{({ brands }) => {
        const list = brands.filter(b => showArchived || b.status !== 'Archived');
        const rows = treeOrder(list);
        const hidden = (b: Brand & { depth: number }) => { for (let p = b.parentId; p; p = brands.find(x => x.id === p)?.parentId ?? null) if (!open.has(p)) return true; return false; };
        const withKids = rows.filter(r => r.hasKids).map(r => r.id);
        const toConfirm = brands.filter(b => b.toConfirm && b.status !== 'Archived').length;
        return (
          <>
            <div className="toolbar">
              <button className="btn sm ghost" onClick={() => setOpen(new Set(withKids))}>Expand all</button>
              <button className="btn sm ghost" onClick={() => setOpen(new Set())}>Collapse all</button>
              <label className="chk"><input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} /> Show archived</label>
              <span className="muted">{plural(brands.filter(b => !b.parentId).length, 'primary brand')} · {plural(brands.length, 'record')} · {toConfirm} with details to confirm</span>
            </div>
            <div className="tblwrap"><table className="mc-tree">
              <thead><tr><th className="num">No.</th><th>Name</th><th>Category</th><th>Status</th><th className="num">Channels</th><th>Notes</th></tr></thead>
              <tbody>{rows.filter(r => !hidden(r)).map((b, i) => (
                <tr key={b.id}>
                  <td className="num"><strong className="rowno">{i + 1}</strong></td>
                  <td style={{ paddingLeft: 10 + b.depth * 22 }}>
                    {b.hasKids ? <button className="mc-tog" aria-expanded={open.has(b.id)} aria-label={`${open.has(b.id) ? 'Collapse' : 'Expand'} ${b.name}`}
                      onClick={() => setOpen(s => { const n = new Set(s); if (n.has(b.id)) n.delete(b.id); else n.add(b.id); return n; })}>{open.has(b.id) ? '▾' : '▸'}</button> : <span className="mc-tog-sp" />}
                    <a href={href(`mc-brand/${b.id}`)} style={{ fontWeight: b.depth ? 400 : 600 }}>{b.name}</a>
                  </td>
                  <td>{b.category}</td>
                  <td><Status s={b.status} /></td>
                  <td className="num">{b.channelCount || <span className="muted">0</span>}</td>
                  <td>{b.restricted && <Pill cls="warn">Restricted</Pill>} {b.toConfirm && <Pill cls="info">To confirm</Pill>}</td>
                </tr>
              ))}</tbody>
            </table></div>
            {adding && me.data && <BrandForm me={me.data} brands={brands} onClose={() => setAdding(false)} onDone={id => id && go(`mc-brand/${id}`)} />}
          </>
        );
      }}</Loaded>
    </>
  );
}

/** Search across the brands and channels you are allowed to see. */
function MarketingSearch() {
  const [q, setQ] = useState(''), [res, setRes] = useState<{ type: string; id: string; title: string; sub: string; path: string }[] | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const run = (text: string) => {
    setQ(text); clearTimeout(timer.current);
    if (text.trim().length < 2) return setRes(null);
    timer.current = window.setTimeout(() => api.get(`/api/mcc/search?q=${encodeURIComponent(text.trim())}`).then(r => setRes(r.results)).catch(() => setRes([])), 250);
  };
  return (
    <div className="mc-search">
      <input type="search" placeholder="Search brands and channels" aria-label="Search brands and channels" value={q} onChange={e => run(e.target.value)} />
      {res && <div className="mc-search-res" role="listbox">{!res.length ? <div className="muted" style={{ padding: 8 }}>Nothing found.</div> : res.map(r => (
        <a key={r.type + r.id} href={href(`${r.type === 'Brand' ? 'mc-brand' : 'mc-channel'}/${r.id}`)} onClick={() => setRes(null)}>
          <span className="muted" style={{ fontSize: 11 }}>{r.type}</span> <b>{r.title}</b><div className="muted" style={{ fontSize: 12 }}>{r.path} · {r.sub}</div>
        </a>
      ))}</div>}
    </div>
  );
}

/* ---------------- Brand detail ---------------- */

type BrandDetailData = {
  brand: Brand; children: Brand[]; links: { id: string; relation: string; note: string; otherId: string; otherPath: string; direction: string }[];
  channels: (Channel & { shared: boolean })[]; notApplicable: { platform: string; reason: string }[]; legacy: Record<string, number>; history: History[]; canEdit: boolean; canEditChannels: boolean;
};

export function BrandDetail({ id }: { id: string }) {
  const toast = useToast();
  const me = useMcMe();
  const d = useLoad(() => api.get<BrandDetailData>(`/api/mcc/brands/${id}`), [id]);
  const all = useLoad(() => api.get<{ brands: Brand[] }>('/api/mcc/brands'), [id]);
  const [modal, setModal] = useState<'' | 'edit' | 'child' | 'link' | 'channel'>('');
  const [unlink, setUnlink] = useState<string | null>(null);
  const reload = () => { d.reload(); all.reload(); };
  return (
    <Loaded state={d}>{x => {
      const b = x.brand;
      const parents = b.path.split(' › ').slice(0, -1);
      return (
        <>
          <PageHead title={b.name} crumb={<>{crumb('Brand directory', 'mc-brands')}{parents.length > 0 && <> › {parents.join(' › ')}</>}</>}
            sub={<>{b.category} · <Status s={b.status} /> {b.restricted && <Pill cls="warn">Restricted</Pill>}</>}
            actions={x.canEdit && <>
              <button className="btn ghost" onClick={() => setModal('child')}>Add sub-brand</button>
              <button className="btn primary" onClick={() => setModal('edit')}>Edit</button></>} />
          {b.toConfirm && <div className="warnbox"><b>To confirm:</b> {b.toConfirm}</div>}
          <section className="card">
            <h3>Overview</h3>
            <DefList items={[
              ['Mandate', b.mandate], ['Markets', b.markets], ['Priority', b.priority], ['Owner', b.ownerName], ['Launch date', b.launchDate ? fmtDate(b.launchDate) : ''],
              ...(b.category === 'Jurisdiction' || b.practiceAreas.length ? [['Practice areas authorized for marketing', b.practiceAreas.join(', ') || 'None yet'] as [string, ReactNode]] : []),
              ['Tagline', b.tagline], ['Legal entity', b.legalEntity], ['Objectives', b.objectives], ['Guidelines', b.guidelines && <span style={{ whiteSpace: 'pre-wrap' }}>{b.guidelines}</span>],
            ]} />
          </section>
          <BrandWork id={b.id} />
          <section className="card">
            <h3>Sub-brands ({x.children.length})</h3>
            {!x.children.length ? <Empty>Nothing sits under {b.name}.</Empty> : <ul className="mc-list">{x.children.map(c => (
              <li key={c.id}><a href={href(`mc-brand/${c.id}`)}>{c.name}</a> <span className="muted">· {c.category}</span> <Status s={c.status} /> {c.toConfirm && <Pill cls="info">To confirm</Pill>}</li>
            ))}</ul>}
          </section>
          <section className="card">
            <h3>Channels ({x.channels.length}) {x.canEditChannels && <button className="btn sm ghost" style={{ float: 'right' }} onClick={() => setModal('channel')}>Add channel</button>}</h3>
            <DataTable rows={x.channels} rowKey={c => c.id} sort={c => `${c.platform} ${chName(c)}`} empty="No channels recorded for this brand yet." columns={[
              { label: 'Platform', render: c => c.platform },
              { label: 'Account', render: c => <a href={href(`mc-channel/${c.id}`)}>{chName(c)}</a> },
              { label: 'Status', render: c => <ChannelFlags c={c} /> },
              { label: 'Cadence', render: c => c.brandCadence || c.cadence || <span className="muted">—</span> },
            ]} />
            {x.notApplicable.length > 0 && <p className="muted" style={{ marginBottom: 0 }}>Not applicable: {x.notApplicable.map(n => `${n.platform}${n.reason ? ` (${n.reason})` : ''}`).join(', ')}</p>}
          </section>
          <section className="card">
            <h3>Linked brands ({x.links.length}) {x.canEdit && <button className="btn sm ghost" style={{ float: 'right' }} onClick={() => setModal('link')}>Link a brand</button>}</h3>
            <p className="muted" style={{ marginTop: 0 }}>Linked records are shared, not copied (for example a book series and the brand whose audience it serves).</p>
            {!x.links.length ? <Empty>No linked brands.</Empty> : <ul className="mc-list">{x.links.map(l => (
              <li key={l.id}><a href={href(`mc-brand/${l.otherId}`)}>{l.otherPath}</a> <span className="muted">· {l.relation}{l.note ? ` · ${l.note}` : ''}</span>
                {x.canEdit && <button className="btn sm ghost danger" onClick={() => setUnlink(l.id)}>Unlink</button>}</li>
            ))}</ul>}
          </section>
          {b.legacyBrand && <section className="card">
            <h3>Recorded under “{b.legacyBrand}”</h3>
            <p className="muted" style={{ marginTop: 0 }}>Work recorded before the Command Centre uses the older brand name.</p>
            <DefList items={[
              ['Campaigns', <a href={href('campaigns')}>{x.legacy.campaigns ?? 0}</a>], ['Team tasks', <a href={href('team')}>{x.legacy.tasks ?? 0}</a>],
              ['Marketing expenses', <a href={href('mk-expenses')}>{x.legacy.expenses ?? 0}</a>],
            ]} />
          </section>}
          <section className="card"><h3>History</h3><HistoryList items={x.history} /></section>
          {modal === 'edit' && me.data && all.data && <BrandForm me={me.data} brands={all.data.brands} brand={b} onClose={() => setModal('')} onDone={reload} onDeleted={() => go('mc-brands')} />}
          {modal === 'child' && me.data && all.data && <BrandForm me={me.data} brands={all.data.brands} parentId={b.id} onClose={() => setModal('')} onDone={nid => nid && go(`mc-brand/${nid}`)} />}
          {modal === 'link' && all.data && <FormModal title={`Link ${b.name} to another brand`} onClose={() => setModal('')} fields={[
            { k: 'linkedBrandId', l: 'Brand', t: 'select', req: true, o: treeOrder(all.data.brands).filter(o => o.id !== b.id && o.status !== 'Archived').map(o => [o.id, o.path] as [string, string]) },
            { k: 'relation', l: 'Relationship', t: 'select', o: MC_LINK_RELATIONS, blank: false }, { k: 'note', l: 'Note' },
          ]} initial={{ relation: 'Audience' }} onSubmit={async v => { await api.post(`/api/mcc/brands/${b.id}/links`, v); toast('Brands linked.'); reload(); }} />}
          {modal === 'channel' && me.data && all.data && <ChannelForm me={me.data} brands={all.data.brands} brandId={b.id} onClose={() => setModal('')} onDone={reload} />}
          {unlink && <Confirm title="Unlink these brands?" text="The link is removed from both brands. Nothing else changes." label="Unlink" onClose={() => setUnlink(null)}
            onConfirm={async () => { await api.del(`/api/mcc/brands/${b.id}/links/${unlink}`); toast('Unlinked.'); reload(); }} />}
        </>
      );
    }}</Loaded>
  );
}

/* ---------------- Channels ---------------- */

/** Status in words: the matrix label, plus Shared and Unverified when they apply. */
function ChannelFlags({ c }: { c: Pick<Channel, 'status' | 'shared' | 'unverified'> }) {
  const cls = c.status === 'Active' ? 'ok' : c.status === 'Paused' ? 'warn' : c.status === 'Archived' ? '' : 'info';
  return <span className="mc-flags"><Pill cls={cls}>{MATRIX_LABEL[c.status] ?? c.status}</Pill>{c.shared && <Pill cls="pink">Shared</Pill>}{c.unverified && c.status !== 'Archived' && <Pill>Unverified</Pill>}</span>;
}

function channelFields(me: Me, brands: Brand[], creating: boolean, scope: (id: string) => boolean): Field[] {
  const people = me.people.map(p => [p.id, p.name] as [string, string]);
  return [
    ...(creating ? [{ k: 'brandId', l: 'Brand', t: 'select', req: true, o: treeOrder(brands).filter(b => b.status !== 'Archived' && scope(b.id)).map(b => [b.id, b.path] as [string, string]), help: 'A shared account is one record: link it to more brands from the channel page.' } as Field] : []),
    { k: 'platform', l: 'Platform', t: 'select', o: MC_PLATFORMS, req: true },
    { k: 'status', l: 'Status', t: 'select', o: MC_CHANNEL_STATUSES, blank: false, help: 'Proposed shows as Planned in the matrix, Setup as In development.' },
    { k: 'accountName', l: 'Account name' }, { k: 'handle', l: 'Handle', help: 'For example @lawgirl' },
    { k: 'url', l: 'Web address', full: true },
    { k: 'h1', l: 'Ownership and access', t: 'h' },
    { k: 'ownerId', l: 'Owner', t: 'select', o: people, blank: 'Not assigned' }, { k: 'backupOwnerId', l: 'Backup owner', t: 'select', o: people, blank: 'Not assigned' },
    { k: 'custodian', l: 'Custodian (who holds access)' },
    { k: 'passwordLocation', l: 'Where the password is kept', help: 'For example “1Password › Marketing vault”. Never the password itself.' },
    { k: 'h2', l: 'Publishing', t: 'h' },
    { k: 'audience', l: 'Audience' }, { k: 'cadence', l: 'Cadence', help: 'For example “3 posts a week”' },
    { k: 'socialpilot', l: 'SocialPilot', t: 'select', o: MC_SOCIALPILOT, blank: false }, { k: 'timezone', l: 'Time zone' },
    { k: 'launchDate', l: 'Launch date', t: 'date' }, { k: 'lastPublished', l: 'Last published', t: 'date' }, { k: 'nextScheduled', l: 'Next scheduled', t: 'date' },
    { k: 'externalId', l: 'Platform account ID' },
    { k: 'h3', l: 'Measurement', t: 'h' },
    { k: 'followers', l: 'Followers', t: 'number', help: 'Leave empty when not measured; it is never shown as zero.' }, { k: 'metricDate', l: 'Date of the count', t: 'date' },
    { k: 'engagement', l: 'Engagement', help: 'As reported by the platform, with its date above.' },
    { k: 'notes', l: 'Notes', t: 'textarea', rows: 2 },
  ];
}
const channelPayload = (v: Values) => ({
  ...v, ownerId: v.ownerId || null, backupOwnerId: v.backupOwnerId || null, timezone: v.timezone || 'America/Toronto',
  followers: v.followers === '' || v.followers === null || v.followers === undefined ? null : Number(v.followers),
});

function ChannelForm({ me, brands, channel, brandId, platform, onClose, onDone, onDeleted }: { me: Me; brands: Brand[]; channel?: Channel; brandId?: string; platform?: string; onClose: () => void; onDone: (id?: string) => void; onDeleted?: () => void }) {
  const toast = useToast();
  const inScope = (id: string) => me.role === 'Executive' || me.role === 'Manager' || (me.role === 'Contributor' && me.scope.includes(id));
  return (
    <FormModal title={channel ? `Edit ${channel.platform}: ${chName(channel)}` : 'Add a channel'} fields={channelFields(me, brands, !channel, inScope)}
      initial={channel ? { ...channel, followers: channel.followers ?? '' } : { brandId: brandId ?? '', platform: platform ?? '', status: 'Proposed', socialpilot: 'Unknown', timezone: 'America/Toronto' }}
      note={<>Momentum never stores passwords. Record only where they are kept.{channel && <> <DeleteRecord type="mc-channel" id={channel.id} onDone={() => { onClose(); (onDeleted ?? onDone)(); }} /></>}</>}
      onClose={onClose} onSubmit={async v => {
        if (channel) { await api.put(`/api/mcc/channels/${channel.id}`, { ...channelPayload(v), rev: channel.rev }); toast('Channel saved.'); onDone(); }
        else { const r = await api.post<{ id: string }>('/api/mcc/channels', { ...channelPayload(v), brandIds: [v.brandId] }); toast('Channel added.'); onDone(r.id); }
      }} />
  );
}

export function ChannelDetail({ id }: { id: string }) {
  const toast = useToast();
  const me = useMcMe();
  const d = useLoad(() => api.get<{ channel: Channel; history: History[] }>(`/api/mcc/channels/${id}`), [id]);
  const all = useLoad(() => api.get<{ brands: Brand[] }>('/api/mcc/brands'), []);
  const [modal, setModal] = useState<'' | 'edit' | 'link'>('');
  const [unlink, setUnlink] = useState<string | null>(null);
  return (
    <Loaded state={d}>{({ channel: c, history }) => (
      <>
        <PageHead title={`${c.platform}: ${chName(c)}`} crumb={crumb('Channel inventory', 'mc-channels')} sub={<ChannelFlags c={c} />}
          actions={c.canEdit && <>
            <button className="btn ghost" onClick={() => api.post(`/api/mcc/channels/${c.id}/verify`).then(() => { toast('Marked verified today.'); d.reload(); }).catch(e => toast(e.message))}>Mark verified</button>
            <button className="btn primary" onClick={() => setModal('edit')}>Edit</button></>} />
        <section className="card">
          <h3>Brands ({c.brands.length}) {c.canEdit && <button className="btn sm ghost" style={{ float: 'right' }} onClick={() => setModal('link')}>Link to another brand</button>}</h3>
          {c.shared && <p className="muted" style={{ marginTop: 0 }}>A shared account: one record, shown under each brand. A change here shows everywhere.</p>}
          <ul className="mc-list">{c.brands.map(b => (
            <li key={b.id}><a href={href(`mc-brand/${b.id}`)}>{b.path}</a>{c.canEdit && c.brands.length > 1 && <button className="btn sm ghost danger" onClick={() => setUnlink(b.id)}>Unlink</button>}</li>
          ))}</ul>
        </section>
        <section className="card">
          <h3>Details</h3>
          <DefList items={[
            ['Account name', c.accountName], ['Handle', c.handle], ['Web address', c.url && <a href={c.url} target="_blank" rel="noopener noreferrer">{c.url} ↗</a>],
            ['Owner', c.ownerName], ['Backup owner', c.backupOwnerName], ['Custodian', c.custodian], ['Where the password is kept', c.passwordLocation],
            ['Verified', c.verifiedAt ? fmtDateTime(c.verifiedAt) : 'Not yet verified'], ['Audience', c.audience], ['Cadence', c.cadence], ['SocialPilot', c.socialpilot],
            ['Time zone', c.timezone], ['Launch date', c.launchDate && fmtDate(c.launchDate)], ['Last published', c.lastPublished && fmtDate(c.lastPublished)],
            ['Next scheduled', c.nextScheduled && fmtDate(c.nextScheduled)],
            ['Followers', c.followers === null ? 'Not measured' : `${c.followers.toLocaleString('en-CA')} on ${fmtDate(c.metricDate)}`], ['Engagement', c.engagement],
            ['Platform account ID', c.externalId], ['Notes', c.notes && <span style={{ whiteSpace: 'pre-wrap' }}>{c.notes}</span>],
          ]} />
        </section>
        <section className="card"><h3>History</h3><HistoryList items={history} /></section>
        {modal === 'edit' && me.data && all.data && <ChannelForm me={me.data} brands={all.data.brands} channel={c} onClose={() => setModal('')} onDone={() => d.reload()} onDeleted={() => go('mc-channels')} />}
        {modal === 'link' && all.data && <FormModal title="Link this account to another brand" onClose={() => setModal('')} fields={[
          { k: 'brandId', l: 'Brand', t: 'select', req: true, o: treeOrder(all.data.brands).filter(b => !c.brandIds.includes(b.id) && b.status !== 'Archived').map(b => [b.id, b.path] as [string, string]) },
          { k: 'cadence', l: 'This brand’s cadence on the account', help: 'Only if different from the account’s cadence.' },
        ]} onSubmit={async v => { await api.post(`/api/mcc/channels/${c.id}/brands`, v); toast('Linked.'); d.reload(); }} />}
        {unlink && <Confirm title="Unlink this brand?" text="The account stays recorded under its other brands." label="Unlink" onClose={() => setUnlink(null)}
          onConfirm={async () => { await api.del(`/api/mcc/channels/${c.id}/brands/${unlink}`); toast('Unlinked.'); d.reload(); }} />}
      </>
    )}</Loaded>
  );
}

/* ---------------- Channel inventory ---------------- */

type ImportResult = {
  committed: boolean; importId?: string; rows: number; newCount: number; linkCount: number; ignoredColumns: string[];
  duplicates: { line: number; message: string }[]; links: { line: number; message: string }[]; errors: { line: number; message: string }[]; notes: { line: number; message: string }[];
  preview: { line: number; platform: string; name: string; brands: string; status: string }[];
};

function ImportChannels({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null), [p, setP] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const url = (commit: boolean) => `/api/mcc/import?name=${encodeURIComponent(file?.name ?? '')}${commit ? '&commit=1' : ''}`;
  const check = async (f: File) => {
    setFile(f); setP(null); setErr(''); setBusy(true);
    try { setP(await api.upload<ImportResult>(`/api/mcc/import?name=${encodeURIComponent(f.name)}`, f)); } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const commit = async () => {
    setBusy(true); setErr('');
    try { const r = await api.upload<ImportResult>(url(true), file!); toast(`${plural(r.newCount, 'channel')} added, ${plural(r.linkCount, 'link')} made. You can undo this import from the list below.`); onDone(); onClose(); }
    catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  const list = (items: { line: number; message: string }[]) => <ul>{items.map((d, i) => <li key={i}>Row {d.line}: {d.message}</li>)}</ul>;
  return (
    <Modal title="Import channels from a spreadsheet" onClose={onClose} footer={<>
      <button className="btn ghost" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy || !p || (!p.newCount && !p.linkCount)} onClick={commit}>{p ? `Import ${plural(p.newCount, 'channel')}${p.linkCount ? ` and ${plural(p.linkCount, 'link')}` : ''}` : 'Import'}</button></>}>
      <p className="muted" style={{ marginTop: 0 }}>Choose an Excel (.xlsx) or CSV file with a header row. Columns read: <b>Brand</b>, <b>Platform</b>, Account name, Handle, URL, Owner, Status, Cadence, Audience,
        SocialPilot, Followers, Follower count date, Password location, Custodian, Notes. Write a sub-brand as “Parent &gt; Child” when the name appears more than once (e.g. “Mitigate for the public &gt; Canada”); separate several brands with “;”.
        The file is checked first and nothing is saved until you import. A password column is never read.</p>
      <input type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={e => e.target.files?.[0] && check(e.target.files[0])} />
      {busy && !p && <p className="muted">Checking the file…</p>}
      {p && <div style={{ marginTop: 12 }}>
        <p style={{ margin: '0 0 6px' }}>{plural(p.rows, 'row')} read: <b>{p.newCount}</b> new, <b>{p.linkCount}</b> to link to an existing account, {p.duplicates.length} already recorded, {p.errors.length} with errors.</p>
        {p.preview.length > 0 && <details open><summary>New channels</summary><ul>{p.preview.map(r => <li key={r.line}>Row {r.line}: {r.platform} · {r.name} · {r.brands} · {MATRIX_LABEL[r.status] ?? r.status}</li>)}</ul></details>}
        {p.links.length > 0 && <details open><summary>Shared accounts ({p.links.length})</summary>{list(p.links)}</details>}
        {p.notes.length > 0 && <details open><summary>To check after import ({p.notes.length})</summary>{list(p.notes)}</details>}
        {p.duplicates.length > 0 && <details><summary>Already recorded, skipped ({p.duplicates.length})</summary>{list(p.duplicates)}</details>}
        {p.errors.length > 0 && <details open><summary style={{ color: 'var(--bad)' }}>Can’t be imported ({p.errors.length})</summary>{list(p.errors)}</details>}
        {p.ignoredColumns.length > 0 && <p className="note">Columns not read: {p.ignoredColumns.join(', ')}.</p>}
      </div>}
      {err && <p className="err" role="alert">{err}</p>}
    </Modal>
  );
}

type ImportRow = { number?: number | null; id: string; fileName: string; rowsRead: number; createdCount: number; linkedCount: number; skippedCount: number; createdByName: string; createdAt: string; undoneAt: string | null; undoneByName: string | null };

function ImportHistory({ refresh, onUndone }: { refresh: number; onUndone: () => void }) {
  const toast = useToast();
  const d = useLoad(() => api.get<{ imports: ImportRow[] }>('/api/mcc/imports'), [refresh]);
  const [undo, setUndo] = useState<ImportRow | null>(null);
  return (
    <section className="card">
      <h3>Imports</h3>
      <Loaded state={d}>{({ imports }) => (
        <DataTable rows={imports} rowKey={r => r.id} empty="No imports yet." columns={[
          { label: 'When', render: r => fmtDateTime(r.createdAt) }, { label: 'File', render: r => r.fileName || '—' }, { label: 'By', render: r => r.createdByName },
          { label: 'Result', render: r => `${r.createdCount} new, ${r.linkedCount} linked, ${r.skippedCount} skipped` },
          { label: '', render: r => r.undoneAt ? <span className="muted">Undone {fmtDate(r.undoneAt.slice(0, 10))}{r.undoneByName ? ` by ${r.undoneByName}` : ''}</span> : <button className="btn sm ghost" onClick={() => setUndo(r)}>Undo</button> },
        ]} />
      )}</Loaded>
      {undo && <Confirm title="Undo this import?" label="Undo import" onClose={() => setUndo(null)}
        text={<>The links this import made are removed, and so are the channels it added. Channels someone has edited since are kept (you’ll see which).</>}
        onConfirm={async () => {
          const r = await api.post<{ removed: number; kept: string[] }>(`/api/mcc/imports/${undo.id}/undo`);
          toast(`${plural(r.removed, 'channel')} removed.${r.kept.length ? ` Kept because they were edited: ${r.kept.join(', ')}.` : ''}`);
          d.reload(); onUndone();
        }} />}
    </section>
  );
}

export function ChannelInventory() {
  const toast = useToast();
  const me = useMcMe();
  const d = useLoad(() => api.get<{ channels: Channel[] }>('/api/mcc/channels'), []);
  const all = useLoad(() => api.get<{ brands: Brand[] }>('/api/mcc/brands'), []);
  const [platform, setPlatform] = useState(''), [status, setStatus] = useState(''), [brand, setBrand] = useState(''), [flag, setFlag] = useState('');
  const [modal, setModal] = useState<'' | 'add' | 'import'>('');
  const [refresh, setRefresh] = useState(0);
  const canAdd = !!me.data && (me.data.canEditBrands || (me.data.role === 'Contributor' && me.data.scope.length > 0));
  return (
    <>
      <PageHead title="Channel inventory" crumb="Marketing Command Centre"
        sub="Every account and property, one record each. A shared account is linked to each brand that uses it. Passwords are never kept here."
        actions={<>
          <button className="btn ghost" onClick={() => api.download('/api/mcc/channels.csv', 'marketing-channels.csv').catch(e => toast(e.message))}>Export CSV</button>
          {me.data?.canImport && <button className="btn ghost" onClick={() => setModal('import')}>Import</button>}
          {canAdd && <button className="btn primary" onClick={() => setModal('add')}>Add channel</button>}
        </>} />
      <div className="toolbar">
        <select aria-label="Platform" value={platform} onChange={e => setPlatform(e.target.value)}><option value="">All platforms</option>{MC_PLATFORMS.map(p => <option key={p}>{p}</option>)}</select>
        <select aria-label="Status" value={status} onChange={e => setStatus(e.target.value)}><option value="">All statuses</option>{MC_CHANNEL_STATUSES.map(s => <option key={s} value={s}>{MATRIX_LABEL[s]}</option>)}</select>
        <select aria-label="Brand" value={brand} onChange={e => setBrand(e.target.value)}><option value="">All brands</option>{treeOrder(all.data?.brands ?? []).map(b => <option key={b.id} value={b.id}>{'  '.repeat(b.depth)}{b.name}</option>)}</select>
        <select aria-label="Show" value={flag} onChange={e => setFlag(e.target.value)}><option value="">Everything</option><option value="unverified">Not verified</option><option value="shared">Shared accounts</option><option value="noowner">No owner</option></select>
      </div>
      <Loaded state={d}>{({ channels }) => {
        const rows = channels.filter(c => (!platform || c.platform === platform) && (!status || c.status === status) && (!brand || c.brandIds.includes(brand))
          && (flag !== 'unverified' || c.unverified) && (flag !== 'shared' || c.shared) && (flag !== 'noowner' || !c.ownerId));
        return (
          <DataTable rows={rows} rowKey={c => c.id} sort={c => `${c.platform} ${chName(c)}`} empty={channels.length ? 'No channels match these filters.' : 'No channels recorded yet. Add them one at a time or import your channel spreadsheet.'}
            search={{ placeholder: 'Search channels', text: c => [c.platform, c.accountName, c.handle, c.url, c.notes, ...c.brands.map(b => b.path)].join(' ') }}
            columns={[
              { label: 'Platform', render: c => c.platform },
              { label: 'Account', render: c => <><a href={href(`mc-channel/${c.id}`)}>{chName(c)}</a>{c.handle && c.accountName && <div className="muted" style={{ fontSize: 12 }}>{c.handle}</div>}</> },
              { label: 'Brands', render: c => c.brands.map(b => <div key={b.id} style={{ fontSize: 13 }}>{b.path}</div>) },
              { label: 'Status', render: c => <ChannelFlags c={c} /> },
              { label: 'Owner', render: c => c.ownerName || <span className="muted">Not assigned</span> },
              { label: 'SocialPilot', render: c => c.socialpilot },
              { label: 'Followers', num: true, render: c => c.followers === null ? <span className="muted">—</span> : <span title={`Counted ${c.metricDate}`}>{c.followers.toLocaleString('en-CA')}</span> },
            ]} />
        );
      }}</Loaded>
      {me.data?.canImport && <ImportHistory refresh={refresh} onUndone={() => d.reload()} />}
      {modal === 'add' && me.data && all.data && <ChannelForm me={me.data} brands={all.data.brands} onClose={() => setModal('')} onDone={nid => nid && go(`mc-channel/${nid}`)} />}
      {modal === 'import' && <ImportChannels onClose={() => setModal('')} onDone={() => { d.reload(); setRefresh(n => n + 1); }} />}
    </>
  );
}

/* ---------------- Channel matrix ---------------- */

type MatrixData = {
  platforms: string[]; brands: { id: string; number?: number | null; parentId: string | null; name: string; category: string; status: string; path: string }[];
  channels: Pick<Channel, 'id' | 'platform' | 'accountName' | 'handle' | 'url' | 'status' | 'brandIds' | 'shared' | 'unverified'>[];
  notApplicable: { brandId: string; platform: string; reason: string }[]; canMark: boolean;
};

export function ChannelMatrix() {
  const toast = useToast();
  const me = useMcMe();
  const d = useLoad(() => api.get<MatrixData>('/api/mcc/matrix'), []);
  const all = useLoad(() => api.get<{ brands: Brand[] }>('/api/mcc/brands'), []);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [cols, setCols] = useState<'all' | 'used'>('all');
  const [cell, setCell] = useState<{ brandId: string; platform: string; na?: { reason: string } } | null>(null);
  const [adding, setAdding] = useState<{ brandId: string; platform: string } | null>(null);
  const data = d.data;
  const index = useMemo(() => {
    const m = new Map<string, MatrixData['channels']>();
    for (const c of data?.channels ?? []) for (const b of c.brandIds) m.set(`${b}|${c.platform}`, [...(m.get(`${b}|${c.platform}`) ?? []), c]);
    return m;
  }, [data]);
  return (
    <>
      <PageHead title="Channel matrix" crumb="Marketing Command Centre"
        sub="Which brands are on which platforms. Expand a brand to see what sits under it. Choose an empty cell to add a channel or mark it not applicable." />
      <div className="mc-legend" aria-label="Legend">
        <ChannelFlags c={{ status: 'Active', shared: false, unverified: false }} /> <ChannelFlags c={{ status: 'Setup', shared: false, unverified: false }} />
        <ChannelFlags c={{ status: 'Proposed', shared: false, unverified: false }} /> <ChannelFlags c={{ status: 'Paused', shared: false, unverified: false }} />
        <ChannelFlags c={{ status: 'Archived', shared: false, unverified: false }} /> <Pill cls="pink">Shared</Pill> <Pill>Unverified</Pill>
        <span className="mc-na">Not applicable</span> <span className="muted">— not recorded</span>
      </div>
      <Loaded state={d}>{x => {
        const platforms = cols === 'all' ? x.platforms : x.platforms.filter(p => x.channels.some(c => c.platform === p));
        const rows = treeOrder(x.brands.filter(b => b.status !== 'Archived'));
        const hidden = (b: { parentId: string | null }) => { for (let p = b.parentId; p; p = x.brands.find(y => y.id === p)?.parentId ?? null) if (!open.has(p)) return true; return false; };
        return (
          <>
            <div className="toolbar">
              <button className="btn sm ghost" onClick={() => setOpen(new Set(rows.filter(r => r.hasKids).map(r => r.id)))}>Expand all</button>
              <button className="btn sm ghost" onClick={() => setOpen(new Set())}>Collapse all</button>
              <select aria-label="Platforms shown" value={cols} onChange={e => setCols(e.target.value as 'all' | 'used')}><option value="all">All platforms</option><option value="used">Only platforms in use</option></select>
              <span className="muted">{plural(x.channels.length, 'channel')} recorded · {x.channels.filter(c => c.unverified && c.status !== 'Archived').length} not yet verified</span>
            </div>
            <div className="tblwrap"><table className="mc-matrix">
              <thead><tr><th className="num">No.</th><th>Brand</th>{platforms.map(p => <th key={p}>{p}</th>)}</tr></thead>
              <tbody>{rows.filter(r => !hidden(r)).map((b, i) => (
                <tr key={b.id}>
                  <td className="num"><strong className="rowno">{i + 1}</strong></td>
                  <th scope="row" style={{ paddingLeft: 8 + b.depth * 18 }}>
                    {b.hasKids ? <button className="mc-tog" aria-expanded={open.has(b.id)} aria-label={`${open.has(b.id) ? 'Collapse' : 'Expand'} ${b.name}`}
                      onClick={() => setOpen(s => { const n = new Set(s); if (n.has(b.id)) n.delete(b.id); else n.add(b.id); return n; })}>{open.has(b.id) ? '▾' : '▸'}</button> : <span className="mc-tog-sp" />}
                    <a href={href(`mc-brand/${b.id}`)}>{b.name}</a>
                  </th>
                  {platforms.map(p => {
                    const here = index.get(`${b.id}|${p}`) ?? [];
                    const na = x.notApplicable.find(n => n.brandId === b.id && n.platform === p);
                    return (
                      <td key={p}>
                        {here.map(c => <a key={c.id} className="mc-cell" href={href(`mc-channel/${c.id}`)} title={`${p}: ${chName(c)}`}><ChannelFlags c={c} /></a>)}
                        {!here.length && (na
                          ? <button className="mc-empty mc-na" title={na.reason || undefined} disabled={!x.canMark} onClick={() => setCell({ brandId: b.id, platform: p, na })}>Not applicable</button>
                          : <button className="mc-empty" aria-label={`${b.name}, ${p}: not recorded`} onClick={() => setCell({ brandId: b.id, platform: p })}>—</button>)}
                      </td>
                    );
                  })}
                </tr>
              ))}</tbody>
            </table></div>
          </>
        );
      }}</Loaded>
      {cell && data && <CellModal cell={cell} brand={data.brands.find(b => b.id === cell.brandId)!} canMark={data.canMark}
        canAdd={!!me.data && (me.data.canEditBrands || (me.data.role === 'Contributor' && me.data.scope.includes(cell.brandId)))}
        onAdd={() => { setAdding({ brandId: cell.brandId, platform: cell.platform }); setCell(null); }}
        onMark={async (notApplicable, reason) => { await api.put('/api/mcc/matrix/na', { brandId: cell.brandId, platform: cell.platform, notApplicable, reason }); toast('Saved.'); d.reload(); }}
        onClose={() => setCell(null)} />}
      {adding && me.data && all.data && <ChannelForm me={me.data} brands={all.data.brands} brandId={adding.brandId} platform={adding.platform} onClose={() => setAdding(null)} onDone={() => d.reload()} />}
    </>
  );
}

function CellModal({ cell, brand, canMark, canAdd, onAdd, onMark, onClose }: {
  cell: { brandId: string; platform: string; na?: { reason: string } }; brand: { path: string }; canMark: boolean; canAdd: boolean;
  onAdd: () => void; onMark: (na: boolean, reason: string) => Promise<void>; onClose: () => void;
}) {
  const [reason, setReason] = useState(cell.na?.reason ?? ''), [err, setErr] = useState('');
  const mark = (na: boolean) => onMark(na, reason).then(onClose).catch(e => setErr(e.message));
  return (
    <Modal title={`${brand.path} · ${cell.platform}`} onClose={onClose} size="narrow">
      {cell.na ? <p style={{ marginTop: 0 }}>Marked not applicable{cell.na.reason ? `: ${cell.na.reason}` : '.'}</p> : <p style={{ marginTop: 0 }}>No {cell.platform} channel is recorded for this brand.</p>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {canAdd && <button className="btn primary" onClick={onAdd}>Add {cell.platform} channel</button>}
        {canMark && cell.na && <button className="btn ghost" onClick={() => mark(false)}>Clear “not applicable”</button>}
      </div>
      {canMark && !cell.na && <div style={{ marginTop: 14 }}>
        <label className="lbl" htmlFor="na-reason">Or mark it not applicable (optional reason)</label>
        <div style={{ display: 'flex', gap: 8, marginTop: 4 }}><input id="na-reason" value={reason} onChange={e => setReason(e.target.value)} style={{ flex: 1 }} /><button className="btn ghost" onClick={() => mark(true)}>Not applicable</button></div>
      </div>}
      {!canAdd && !canMark && <p className="muted">You can view the matrix; channels are added by the marketing managers and the contributors assigned to this brand.</p>}
      {err && <p className="err" role="alert">{err}</p>}
    </Modal>
  );
}

/* ---------------- Marketing roles ---------------- */

type RolePerson = { id: string; name: string; staffRole: string; role: McRole; set: boolean; brandIds: string[]; brands: string[]; updatedByName: string; updatedAt: string };

export function MarketingRoles() {
  const toast = useToast();
  const d = useLoad(() => api.get<{ canManage: boolean; people: RolePerson[] }>('/api/mcc/roles'), []);
  const all = useLoad(() => api.get<{ brands: Brand[] }>('/api/mcc/brands'), []);
  const [edit, setEdit] = useState<RolePerson | null>(null);
  return (
    <>
      <PageHead title="Marketing roles" crumb="Marketing Command Centre" sub="Who does what in the Command Centre. Staff need the Marketing division to appear here." />
      <section className="card">
        <DefList items={(Object.keys(ROLE_HELP) as McRole[]).map(r => [r, ROLE_HELP[r]])} />
        <p className="muted" style={{ marginBottom: 0 }}>Without a role set here, administrators are managers and other staff are contributors with no brands assigned (so read only). The Owner is always the executive. Restricted property records are seen only by the executive and Properties staff.</p>
      </section>
      <Loaded state={d}>{({ canManage, people }) => (
        <DataTable rows={people} rowKey={p => p.id} empty="Nobody has the Marketing division yet." columns={[
          { label: 'Name', render: p => p.name },
          { label: 'Marketing role', render: p => <>{p.role}{!p.set && p.staffRole !== 'Owner' && <span className="muted"> (default)</span>}</> },
          { label: 'Brands', render: p => p.role === 'Contributor' || p.role === 'Reviewer' ? (p.brands.length ? p.brands.join('; ') : <span className="muted">None assigned</span>) : <span className="muted">All</span> },
          { label: 'Set by', render: p => p.updatedByName ? <span className="muted">{p.updatedByName}, {fmtDate(p.updatedAt.slice(0, 10))}</span> : '' },
          { label: '', render: p => canManage && p.staffRole !== 'Owner' ? <button className="btn sm ghost" onClick={() => setEdit(p)}>Change</button> : null },
        ]} />
      )}</Loaded>
      {edit && all.data && <FormModal title={`Marketing role for ${edit.name}`} onClose={() => setEdit(null)} initial={{ role: edit.set ? edit.role : '', brandIds: edit.brandIds }} fields={[
        { k: 'role', l: 'Role', t: 'select', blank: `Default (${edit.staffRole === 'Administrator' ? 'Manager' : 'Contributor'})`, o: MC_ROLES },
        { k: 'brandIds', l: 'Brands they work on (everything below each is included)', t: 'multi', when: v => v.role === 'Contributor' || v.role === 'Reviewer' || (!v.role && edit.staffRole !== 'Administrator'),
          o: treeOrder(all.data.brands).filter(b => b.depth <= 1 && b.status !== 'Archived').map(b => [b.id, b.path] as [string, string]) },
      ]} onSubmit={async v => {
        await api.put(`/api/mcc/roles/${edit.id}`, { role: v.role || (v.brandIds?.length ? 'Contributor' : null), brandIds: v.brandIds ?? [] });
        toast('Role saved.'); d.reload();
      }} />}
    </>
  );
}

export const MC_PAGES = ['mc-matrix', 'mc-brands', 'mc-brand', 'mc-channels', 'mc-channel', 'mc-roles'];
