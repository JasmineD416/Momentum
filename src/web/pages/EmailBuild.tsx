import { useMemo, useState } from 'react';
import { CONSENT_BASES, renderEmail, type Block } from '../../shared/email';
import { api } from '../api';
import { fmtDateTime } from '../format';
import { go, href } from '../router';
import { isAdmin, useSession } from '../session';
import { Confirm, DataTable, Empty, FormModal, Loaded, Modal, PageHead, Pill, Status, useLoad, useToast } from '../ui';
import { EmailNav } from './Email';
import { BlockEditor, BrandSelect, STARTER_BLOCKS, n, nameOf, useBrands } from './emailShared';

/* ---------------- Segments ---------------- */
type Leaf = { kind: 'text' | 'date' | 'member' | 'custom' | 'engagement'; field: string; op: string; value: string | string[] | number };
type Rules = Leaf | { all: Rules[] } | { any: Rules[] };
type Segment = { number?: number | null; id: string; brand: string; name: string; rules: Rules; createdByName: string | null; updatedAt: string; rev: number };

const TEXT_FIELDS: [string, string][] = [['province', 'Province or state'], ['country', 'Country'], ['city', 'City'], ['job_title', 'Job title'], ['company', 'Organization'],
  ['organization_type', 'Organization type'], ['industry', 'Industry'], ['email', 'Email'], ['consent_basis', 'Consent basis'], ['email_status', 'Address check']];
const DATE_FIELDS: [string, string][] = [['consent_date', 'Consent date'], ['subscribed_at', 'Added to the list']];
const MEMBER_FIELDS: [string, string][] = [['tag', 'Tag'], ['directory', 'Directory'], ['segment', 'Another segment']];
const ENGAGE_FIELDS: [string, string][] = [['clicked', 'Clicked a link'], ['delivered', 'Received an email']];
const ENGAGE_OPS: [string, string][] = [['within_days', 'in the last (days)'], ['not_within_days', 'not in the last (days)']];
const CUSTOM_OPS: [string, string][] = [...[['is', 'is'], ['is_not', 'is not'], ['contains', 'contains'], ['is_empty', 'is empty'], ['not_empty', 'is not empty']] as [string, string][], ['before', 'is before'], ['after', 'is after']];
const CUSTOM = 'custom:';
const TEXT_OPS: [string, string][] = [['is', 'is'], ['is_not', 'is not'], ['in', 'is one of'], ['not_in', 'is none of'], ['contains', 'contains'], ['starts_with', 'starts with'], ['is_empty', 'is empty'], ['not_empty', 'is not empty']];
const DATE_OPS: [string, string][] = [['within_days', 'within the last (days)'], ['before', 'before'], ['after', 'after']];
const MEMBER_OPS: [string, string][] = [['in', 'is in'], ['not_in', 'is not in']];
const kindOf = (field: string): Leaf['kind'] => (field.startsWith(CUSTOM) ? 'custom' : ENGAGE_FIELDS.some(f => f[0] === field) ? 'engagement' : DATE_FIELDS.some(f => f[0] === field) ? 'date' : MEMBER_FIELDS.some(f => f[0] === field) ? 'member' : 'text');
const labelOf = (field: string) => [...TEXT_FIELDS, ...DATE_FIELDS, ...MEMBER_FIELDS, ...ENGAGE_FIELDS].find(f => f[0] === field)?.[1] ?? field;
const opsFor = (k: Leaf['kind']) => (k === 'date' ? DATE_OPS : k === 'member' ? MEMBER_OPS : k === 'engagement' ? ENGAGE_OPS : k === 'custom' ? CUSTOM_OPS : TEXT_OPS);

function describe(r: Rules, names: Record<string, string>): string {
  if ('all' in r) return r.all.map(x => describe(x, names)).join(' and ');
  if ('any' in r) return r.any.map(x => describe(x, names)).join(' or ');
  const v = Array.isArray(r.value) ? r.value.map(x => names[x] ?? x).join(', ') : String(r.value);
  return `${labelOf(r.field)} ${opsFor(r.kind).find(o => o[0] === r.op)?.[1] ?? r.op}${['is_empty', 'not_empty'].includes(r.op) ? '' : ` ${v}`}`;
}

type Preview = { matched: number; subscribed: number; needsReview: number; sample: string[] };
function SegmentEditor({ brand, seg, segments, onClose, onSaved }: { brand: string; seg: Segment | null; segments: Segment[]; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const tags = useLoad(() => api.get<{ tags: { id: string; name: string }[] }>(`/api/email/tags?brand=${brand}`), [brand]);
  const dirs = useLoad(() => api.get<{ directories: { id: string; name: string }[] }>(`/api/email/directories?brand=${brand}`), [brand]);
  const cfs = useLoad(() => api.get<{ fields: { key: string; label: string; type: string }[] }>(`/api/email/fields/${brand}`), [brand]);
  const init = seg?.rules;
  const flat = init && ('all' in init || 'any' in init) && (('all' in init ? init.all : init.any) as Rules[]).every(x => 'kind' in x);
  const [name, setName] = useState(seg?.name ?? '');
  const [mode, setMode] = useState<'all' | 'any'>(init && 'any' in init ? 'any' : 'all');
  const [leaves, setLeaves] = useState<Leaf[]>(init ? (flat ? (('all' in init ? init.all : (init as { any: Rules[] }).any) as Leaf[]) : 'kind' in init ? [init as Leaf] : []) : [{ kind: 'text', field: 'province', op: 'is', value: 'ON' }]);
  const [preview, setPreview] = useState<Preview | null>(null), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const complex = !!init && !flat && !('kind' in init);
  const rules = (): Rules => ({ [mode]: leaves.map(l => ({ ...l, value: (l.kind === 'date' && l.op === 'within_days') || l.kind === 'engagement' ? Number(l.value) || 0 : l.value })) } as Rules);
  const options = (field: string): [string, string][] => field === 'tag' ? (tags.data?.tags ?? []).map(t => [t.id, t.name]) : field === 'directory' ? (dirs.data?.directories ?? []).map(d => [d.id, d.name]) : segments.filter(s => s.id !== seg?.id).map(s => [s.id, s.name]);
  const set = (i: number, l: Partial<Leaf>) => { setLeaves(ls => ls.map((x, j) => (j === i ? { ...x, ...l } : x))); setPreview(null); };
  const run = async (save: boolean) => {
    setErr(''); setBusy(true);
    try {
      if (!save) setPreview(await api.post<Preview>('/api/email/segments/preview', { brand, rules: rules() }));
      else {
        if (seg) await api.put(`/api/email/segments/${seg.id}`, { name, rules: rules(), rev: seg.rev });
        else await api.post('/api/email/segments', { brand, name, rules: rules() });
        toast('Segment saved.'); onSaved(); onClose();
      }
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Modal title={seg ? `Segment: ${seg.name}` : 'New segment'} onClose={onClose}>
      {complex ? <p className="warnbox">These rules were built elsewhere and can’t be edited here.</p> : <>
        <div className="fgrid">
          <div className="field full"><label htmlFor="sg-name">Name</label><input id="sg-name" value={name} maxLength={150} onChange={e => setName(e.target.value)} /></div>
          <div className="field full"><label htmlFor="sg-mode">People who match</label><select id="sg-mode" value={mode} onChange={e => { setMode(e.target.value as 'all' | 'any'); setPreview(null); }}><option value="all">all of these conditions</option><option value="any">any of these conditions</option></select></div>
        </div>
        {leaves.map((l, i) => {
          const ops = opsFor(l.kind);
          return (
            <div key={i} className="toolbar" style={{ gap: 6, flexWrap: 'wrap' }}>
              <select aria-label="Field" value={l.kind === 'custom' ? CUSTOM + l.field : l.field} onChange={e => { const k = kindOf(e.target.value); set(i, { field: k === 'custom' ? e.target.value.slice(CUSTOM.length) : e.target.value, kind: k, op: opsFor(k)[0][0], value: k === 'member' ? [] : k === 'date' || k === 'engagement' ? 30 : '' }); }}>
                <optgroup label="Contact">{TEXT_FIELDS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</optgroup>
                <optgroup label="Dates">{DATE_FIELDS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</optgroup>
                <optgroup label="Lists">{MEMBER_FIELDS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</optgroup>
                <optgroup label="Engagement">{ENGAGE_FIELDS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</optgroup>
                {(cfs.data?.fields.length ?? 0) > 0 && <optgroup label="Custom fields">{cfs.data!.fields.map(f => <option key={f.key} value={CUSTOM + f.key}>{f.label}</option>)}</optgroup>}
              </select>
              <select aria-label="Condition" value={l.op} onChange={e => set(i, { op: e.target.value })}>{ops.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>
              {l.kind === 'member' ? (
                <select aria-label="Value" multiple value={l.value as string[]} onChange={e => set(i, { value: [...e.target.selectedOptions].map(o => o.value) })} style={{ minWidth: 180, minHeight: 60 }}>
                  {options(l.field).map(([v, t]) => <option key={v} value={v}>{t}</option>)}
                </select>
              ) : l.field === 'consent_basis' && ['is', 'is_not'].includes(l.op) ? (
                <select aria-label="Value" value={String(l.value)} onChange={e => set(i, { value: e.target.value })}><option value="">—</option>{CONSENT_BASES.map(b => <option key={b.id} value={b.id}>{b.short}</option>)}</select>
              ) : !['is_empty', 'not_empty'].includes(l.op) && (
                <input aria-label="Value" type={l.kind === 'engagement' ? 'number' : l.kind === 'date' ? (l.op === 'within_days' ? 'number' : 'date') : l.kind === 'custom' && cfs.data?.fields.find(f => f.key === l.field)?.type === 'date' ? 'date' : 'text'} value={Array.isArray(l.value) ? l.value.join(', ') : String(l.value)}
                  placeholder={['in', 'not_in'].includes(l.op) ? 'ON, AB, BC' : ''}
                  onChange={e => set(i, { value: ['in', 'not_in'].includes(l.op) ? e.target.value.split(',').map(x => x.trim()).filter(Boolean) : e.target.value })} />
              )}
              <button type="button" className="btn sm ghost" aria-label="Remove condition" onClick={() => { setLeaves(ls => ls.filter((_, j) => j !== i)); setPreview(null); }}>✕</button>
            </div>
          );
        })}
        <button type="button" className="btn sm" onClick={() => setLeaves(ls => [...ls, { kind: 'text', field: 'job_title', op: 'contains', value: '' }])}>+ Condition</button>
        {preview && <div className="infobox" style={{ marginTop: 10 }}>
          <strong>{n(preview.matched)}</strong> on the list match · <strong>{n(preview.subscribed)}</strong> subscribed{preview.needsReview > 0 && ` · ${n(preview.needsReview)} need evidence review`}.
          {preview.sample.length > 0 && <div className="muted" style={{ fontSize: 12 }}>For example: {preview.sample.join(', ')}</div>}
          <div className="muted" style={{ fontSize: 12 }}>Who is actually emailed is decided when a mailing is sent: consent, blocks and the frequency cap always apply on top.</div>
        </div>}
      </>}
      {err && <p className="err" role="alert">{err}</p>}
      <div className="form-actions">
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        {!complex && <><button className="btn" disabled={busy} onClick={() => run(false)}>Count</button><button className="btn primary" disabled={busy || !name.trim()} onClick={() => run(true)}>Save</button></>}
      </div>
    </Modal>
  );
}

export function EmailSegments({ brand: initial }: { brand?: string }) {
  const toast = useToast();
  const brands = useBrands();
  const [brandSel, setBrand] = useState(initial ?? '');
  const b = brandSel || brands.data?.brands[0]?.id || '';
  const list = useLoad(() => (b ? api.get<{ segments: Segment[] }>(`/api/email/segments?brand=${b}`) : Promise.resolve({ segments: [] })), [b]);
  const tags = useLoad(() => (b ? api.get<{ tags: { id: string; name: string }[] }>(`/api/email/tags?brand=${b}`) : Promise.resolve({ tags: [] })), [b]);
  const dirs = useLoad(() => (b ? api.get<{ directories: { id: string; name: string }[] }>(`/api/email/directories?brand=${b}`) : Promise.resolve({ directories: [] })), [b]);
  const [editing, setEditing] = useState<Segment | 'new' | null>(null), [removing, setRemoving] = useState<Segment | null>(null);
  const names: Record<string, string> = Object.fromEntries([...(tags.data?.tags ?? []), ...(dirs.data?.directories ?? []), ...(list.data?.segments ?? [])].map(x => [x.id, x.name]));
  return (
    <>
      <PageHead title="Segments" crumb={<a href={href('email')}>Email lists</a>} sub="Saved groups of people on one brand’s list, by province, role, organization type, industry, tags or directories. A segment narrows an audience; it never gets around consent."
        actions={b ? <button className="btn primary" onClick={() => setEditing('new')}>New segment</button> : undefined} />
      <EmailNav active="email-segments" />
      <Loaded state={brands}>{bs => bs.brands.length ? <div className="toolbar"><BrandSelect brands={bs.brands} value={b} onChange={setBrand} /></div> : <Empty>You don’t have access to any brand’s list.</Empty>}</Loaded>
      <Loaded state={list}>{x => (
        <DataTable rows={x.segments} rowKey={s => s.id} no={s => s.number} empty="No segments yet."
          columns={[
            { label: 'Segment', render: s => <><button className="linkbtn" onClick={() => setEditing(s)}><strong>{s.name}</strong></button><div className="muted">{describe(s.rules, names)}</div></> },
            { label: 'Updated', render: s => <>{fmtDateTime(s.updatedAt)}<div className="muted">{s.createdByName}</div></> },
            { label: '', render: s => <div className="acts-cell"><button className="btn sm ghost" onClick={() => setEditing(s)}>Edit</button><button className="btn sm ghost" onClick={() => setRemoving(s)}>Delete</button></div> },
          ]} />
      )}</Loaded>
      {editing && <SegmentEditor brand={b} seg={editing === 'new' ? null : editing} segments={list.data?.segments ?? []} onClose={() => setEditing(null)} onSaved={list.reload} />}
      {removing && <Confirm title="Delete segment" label="Delete" text={`Delete “${removing.name}”? Mailings and segments that use it must be changed first.`} onClose={() => setRemoving(null)}
        onConfirm={async () => { await api.del(`/api/email/segments/${removing.id}`); toast('Deleted.'); list.reload(); }} />}
    </>
  );
}

/* ---------------- Templates ---------------- */
type TemplateRow = { number?: number | null; id: string; brand: string | null; name: string; status: string; version: number; updatedAt: string; approvedAt: string | null; approvedByName: string | null; rev: number };
type TemplateDetail = { template: TemplateRow & { blocks: Block[]; createdBy: string }; versions: { version: number; savedAt: string; savedByName: string | null }[] };
const SAMPLE = { email: 'pat.sample@example.com', firstName: 'Pat', lastName: 'Sample', company: 'Sample Co', jobTitle: 'Adjuster', province: 'ON' };

function TemplateEditor({ id, brandName, onClose, onChanged }: { id: string; brandName: string; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const d = useLoad(() => api.get<TemplateDetail>(`/api/email/templates/${id}`), [id]);
  const [draft, setDraft] = useState<{ name: string; blocks: Block[] } | null>(null);
  const [err, setErr] = useState('');
  const t = d.data?.template;
  const cur = draft ?? (t ? { name: t.name, blocks: t.blocks } : null);
  const preview = useMemo(() => cur ? renderEmail({ brand: t?.brand ?? '', fromName: brandName, fromEmail: '', replyTo: '', postalAddress: '(Postal address from the sender settings)', contactLine: '(Contact line)', logoUrl: '', accent: '#C14B8A', footerNote: '' },
    { subject: cur.name, preheader: '', format: 'markdown', body: '', blocks: cur.blocks }, SAMPLE, { unsubscribe: '#unsubscribe', preferences: '#preferences' }) : null, [cur, brandName, t?.brand]);
  const act = async (fn: () => Promise<unknown>, msg: string) => { setErr(''); try { await fn(); toast(msg); setDraft(null); d.reload(); onChanged(); } catch (e) { setErr((e as Error).message); } };
  return (
    <Modal title={t ? `Template: ${t.name}` : 'Template'} onClose={onClose}>
      <Loaded state={d}>{x => (
        <>
          <p style={{ marginTop: 0 }}><Status s={x.template.status} /> Version {x.template.version}{x.template.approvedByName && ` · approved by ${x.template.approvedByName}, ${fmtDateTime(x.template.approvedAt)}`}</p>
          <div className="cols2">
            <div>
              <div className="field"><label htmlFor="tp-name">Name</label><input id="tp-name" value={cur!.name} onChange={e => setDraft({ ...cur!, name: e.target.value })} /></div>
              <BlockEditor blocks={cur!.blocks} brand={x.template.brand} onChange={blocks => setDraft({ ...cur!, blocks })} />
            </div>
            <div>{preview && <iframe title="Template preview" sandbox="" srcDoc={preview.html} style={{ width: '100%', height: 520, border: '1px solid var(--line)', borderRadius: 8, background: '#fff' }} />}</div>
          </div>
          {err && <p className="err" role="alert">{err}</p>}
          <div className="form-actions">
            <button className="btn ghost" onClick={() => act(() => api.post(`/api/email/templates/${id}/archive`, { rev: x.template.rev }), 'Archived.')}>Archive</button>
            {x.template.status !== 'Approved' && !draft && <button className="btn" onClick={() => act(() => api.post(`/api/email/templates/${id}/approve`, { rev: x.template.rev }), 'Approved.')}>Approve</button>}
            <button className="btn primary" disabled={!draft} onClick={() => act(() => api.put(`/api/email/templates/${id}`, { name: cur!.name, blocks: cur!.blocks, rev: x.template.rev }), 'Saved as a new version.')}>Save</button>
          </div>
          <p className="muted" style={{ fontSize: 12 }}>Saving makes a new version and needs approving again. Someone other than the author approves.</p>
          {x.versions.length > 1 && <><h4>Earlier versions</h4><ul className="alist">{x.versions.slice(1).map(v => <li key={v.version}><div className="grow">Version {v.version} · {v.savedByName ?? ''} · {fmtDateTime(v.savedAt)}</div><button className="btn sm ghost" disabled={!!draft} onClick={() => act(() => api.post(`/api/email/templates/${id}/restore`, { version: v.version, rev: x.template.rev }), `Version ${v.version} restored as a new draft.`)}>Restore</button></li>)}</ul></>}
        </>
      )}</Loaded>
    </Modal>
  );
}

export function EmailTemplates({ open }: { open?: string }) {
  const { me } = useSession();
  const toast = useToast();
  const brands = useBrands();
  const list = useLoad(() => api.get<{ templates: TemplateRow[] }>('/api/email/templates'), []);
  const [creating, setCreating] = useState(false);
  const bs = brands.data?.brands ?? [];
  return (
    <>
      <PageHead title="Email templates" crumb={<a href={href('email')}>Email lists</a>} sub="Reusable block layouts. A mailing starts from a copy, so changing a template never changes mailings already written."
        actions={<button className="btn primary" onClick={() => setCreating(true)}>New template</button>} />
      <EmailNav active="email-templates" />
      <Loaded state={list}>{x => (
        <DataTable rows={x.templates} rowKey={t => t.id} no={t => t.number} empty="No templates yet."
          columns={[
            { label: 'Template', render: t => <button className="linkbtn" onClick={() => go(`email-template/${t.id}`)}><strong>{t.name}</strong></button> },
            { label: 'Brand', render: t => (t.brand ? nameOf(bs, t.brand) : <Pill>Shared</Pill>) },
            { label: 'Status', render: t => <Status s={t.status} /> }, { label: 'Version', num: true, render: t => t.version },
            { label: 'Updated', render: t => fmtDateTime(t.updatedAt) },
          ]} />
      )}</Loaded>
      {creating && <FormModal title="New template" size="narrow" onClose={() => setCreating(false)} initial={{ brand: bs[0]?.id ?? '' }}
        fields={[{ k: 'brand', l: 'Brand', t: 'select', blank: isAdmin(me) ? 'Shared by every brand' : false, o: bs.map(b => [b.id, b.name] as [string, string]) }, { k: 'name', l: 'Name', req: true }]}
        onSubmit={async v => { const r = await api.post<{ id: string }>('/api/email/templates', { brand: v.brand || null, name: v.name, blocks: STARTER_BLOCKS }); toast('Template created.'); list.reload(); go(`email-template/${r.id}`); }} />}
      {open && <TemplateEditor id={open} brandName={(() => { const t = list.data?.templates.find(x => x.id === open); return t?.brand ? nameOf(bs, t.brand) : 'Your brand'; })()} onClose={() => go('email-templates')} onChanged={list.reload} />}
    </>
  );
}
