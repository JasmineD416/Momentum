import { useState } from 'react';
import { BRAND_FILE_KINDS, TEAM_DOC_SECTIONS } from '../../shared/constants';
import { STAR_SIGNS } from '../../shared/horoscope';
import { api } from '../api';
import { fmtDate } from '../format';
import { go } from '../router';
import { isAdmin, useSession } from '../session';
import { Confirm, Empty, Ext, FormModal, Loaded, Modal, PageHead, Pill, useLoad, useToast, type Field } from '../ui';
import { DeleteRecord } from '../DeleteRecord';

type Doc = {
  id: string; section: string; title: string; kind: string; division: string; description: string; link: string;
  fileName: string | null; contentType: string | null; size: number | null; updatedAt: string; updatedByName: string | null; rev: number;
};
/** A business that letterhead and logos are grouped under (added, renamed and deleted in Momentum). */
type Business = { id: string; name: string; rev: number; files: number };
const MAX_MB = 20;
const fileUrl = (d: Doc, download = false) => `/api/library/${d.id}/file${download ? '?download=1' : ''}`;
const sizeOf = (n: number | null) => (!n ? '' : n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const typeOf = (d: Doc) => (d.fileName?.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toUpperCase();
const PREVIEW = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;

/** The buttons to open or download an item and, for people who may, to change or remove it. */
function DocActions({ d, admin, canChange = admin, onEdit, onFile, onRemove }: { d: Doc; admin: boolean; canChange?: boolean; onEdit: () => void; onFile: () => void; onRemove: () => void }) {
  return (
    <div className="row" style={{ marginTop: 8 }}>
      {d.fileName && d.contentType !== 'image/svg+xml' && /^(application\/pdf|image\/)/.test(d.contentType ?? '') && <a className="btn sm" href={fileUrl(d)} target="_blank" rel="noopener noreferrer">Open</a>}
      {d.fileName && <a className="btn sm primary" href={fileUrl(d, true)}>Download {typeOf(d)}</a>}
      {d.link && <Ext href={d.link}>Open in Box</Ext>}
      {canChange && <><button className="btn sm" onClick={onFile}>{d.fileName ? 'Replace file' : 'Upload file'}</button><button className="btn sm" onClick={onEdit}>Edit</button></>}
      {admin && <button className="btn sm danger" onClick={onRemove}>Remove</button>}
    </div>
  );
}

/** Shared add / edit / upload / remove dialogs for both pages. */
function useDocDialogs(reload: () => void, brand: boolean, businesses: Business[] = []) {
  const toast = useToast();
  const [editing, setEditing] = useState<Doc | { section: string } | null>(null);
  const [uploading, setUploading] = useState<Doc | null>(null);
  const [removing, setRemoving] = useState<Doc | null>(null);
  const fields = (isNew: boolean): Field[] => [
    ...(brand ? [] : [{ k: 'section', l: 'Where it goes', t: 'select' as const, blank: false as const, o: TEAM_DOC_SECTIONS.filter(s => s.id !== 'brand').map(s => [s.id, s.name] as [string, string]) }]),
    ...(brand ? [
      { k: 'division', l: 'Business', t: 'select' as const, blank: 'Momentum / general', o: businesses.map(b => [b.id, b.name] as [string, string]), help: 'Not listed? Close this, select Businesses and add it.' },
      { k: 'kind', l: 'Type', t: 'select' as const, req: true, o: BRAND_FILE_KINDS },
    ] : []),
    { k: 'title', l: 'Title', req: true, full: true, help: brand ? 'For example "JD Law letterhead (Word)" or "Law Girl logo, white".' : undefined },
    { k: 'description', l: 'Description', t: 'textarea', rows: 2 },
    { k: 'link', l: 'Box link', t: 'url', full: true, help: 'Optional, if the file also lives in Box.' },
    ...(isNew ? [{ k: 'file', l: 'File', t: 'file' as const, full: true, help: `Up to ${MAX_MB} MB: PDF, Word, Excel, PowerPoint, images, EPS, AI or ZIP. Or leave it empty and use the Box link.` }] : []),
  ];
  const dialogs = (
    <>
      {editing && <FormModal title={'id' in editing ? 'Edit' : brand ? 'Add letterhead or logo' : 'Add a team document'} onClose={() => setEditing(null)} submitLabel={'id' in editing ? 'Save' : 'Add'}
        initial={'id' in editing ? editing : { section: editing.section, kind: brand ? 'Logo' : '' }} fields={fields(!('id' in editing))}
        note={'id' in editing ? <DeleteRecord type="team-doc" id={editing.id} onDone={() => { setEditing(null); reload(); }} /> : undefined}
        onSubmit={async v => {
          if (!('id' in editing) && !v.file && !v.link) throw new Error('Upload a file or paste a Box link.');
          if (v.file && v.file.size > MAX_MB * 1024 * 1024) throw new Error(`The file is larger than ${MAX_MB} MB.`);
          const payload = { section: brand ? 'brand' : v.section, title: v.title, kind: brand ? v.kind : '', division: brand ? v.division ?? '' : '', description: v.description ?? '', link: v.link ?? '' };
          if ('id' in editing) { await api.patch(`/api/library/${editing.id}`, { ...payload, rev: editing.rev }); toast('Saved.'); reload(); return; }
          const { id } = await api.post<{ id: string }>('/api/library', payload);
          if (v.file) {
            try { await api.upload(`/api/library/${id}/file`, v.file); toast('Added.'); }
            catch (e) { toast(`Added, but the file didn’t upload: ${(e as Error).message} Use Upload file to try again.`); }
          } else toast('Added.');
          reload();
        }} />}
      {uploading && <FormModal title={`${uploading.fileName ? 'Replace' : 'Upload'} file: ${uploading.title}`} size="narrow" onClose={() => setUploading(null)} submitLabel="Upload"
        note={uploading.fileName ? <>This replaces {uploading.fileName}.</> : undefined}
        fields={[{ k: 'file', l: 'File', t: 'file', req: true, full: true, help: `Up to ${MAX_MB} MB.` }]}
        onSubmit={async v => {
          if (v.file.size > MAX_MB * 1024 * 1024) throw new Error(`The file is larger than ${MAX_MB} MB.`);
          await api.upload(`/api/library/${uploading.id}/file`, v.file); toast('File uploaded.'); reload();
        }} />}
      {removing && <Confirm title="Remove this item?" label="Remove" onClose={() => setRemoving(null)}
        text={<>This removes <strong>{removing.title}</strong>{removing.fileName ? ' and its file' : ''} from Momentum for everyone. It can’t be undone (anything in Box stays there).</>}
        onConfirm={async () => { await api.post(`/api/library/${removing.id}/remove`); toast('Removed.'); reload(); }} />}
    </>
  );
  return { dialogs, add: (section: string) => setEditing({ section }), edit: setEditing, upload: setUploading, remove: setRemoving };
}

export function TeamDocuments() {
  const { me } = useSession();
  const admin = isAdmin(me);
  const list = useLoad(() => api.get<{ docs: Doc[] }>('/api/library'), []);
  const d = useDocDialogs(list.reload, false);
  const [q, setQ] = useState('');
  return (
    <>
      <PageHead title="Team documents" sub="The employee handbook, policies and other documents everyone on the team needs."
        actions={<>
          <button className="btn" onClick={() => go('directory')}>Staff directory</button>
          {admin && <button className="btn primary" onClick={() => d.add('handbook')}>Add a document</button>}
        </>} />
      <div className="toolbar"><input type="search" placeholder="Search team documents" value={q} onChange={e => setQ(e.target.value)} aria-label="Search team documents" /></div>
      <Loaded state={list}>{data => <>
        {TEAM_DOC_SECTIONS.filter(s => s.id !== 'brand').map(s => {
          const docs = data.docs.filter(x => x.section === s.id && (!q || [x.title, x.description, x.fileName].join(' ').toLowerCase().includes(q.toLowerCase())));
          return (
            <section className="card" key={s.id}>
              <h3>{s.name}{admin && <button className="btn sm" onClick={() => d.add(s.id)}>Add</button>}</h3>
              {!docs.length ? <p className="muted" style={{ margin: 0 }}>{q ? 'Nothing matches.' : admin ? 'Nothing here yet. Select Add to upload the first one.' : 'Nothing here yet.'}</p> : (
                <ul className="doclist">{docs.map(x => (
                  <li key={x.id}>
                    <div className="doc-title"><strong>{x.title}</strong>{x.fileName && <Pill>{typeOf(x)}</Pill>}</div>
                    {x.description && <div className="muted">{x.description}</div>}
                    <div className="muted" style={{ fontSize: 12 }}>Updated {fmtDate(x.updatedAt.slice(0, 10))}{x.updatedByName ? ` by ${x.updatedByName}` : ''}{x.size ? ` · ${sizeOf(x.size)}` : ''}</div>
                    <DocActions d={x} admin={admin} onEdit={() => d.edit(x)} onFile={() => d.upload(x)} onRemove={() => d.remove(x)} />
                  </li>
                ))}</ul>
              )}
            </section>
          );
        })}
      </>}</Loaded>
      {d.dialogs}
    </>
  );
}

export function BrandFiles() {
  const { me } = useSession();
  const admin = isAdmin(me);
  const list = useLoad(() => api.get<{ docs: Doc[] }>('/api/library?section=brand'), []);
  const biz = useLoad(() => api.get<{ businesses: Business[] }>('/api/library/businesses'), []);
  const businesses = biz.data?.businesses ?? [];
  const reload = () => { list.reload(); biz.reload(); };
  const d = useDocDialogs(reload, true, businesses);
  const [tab, setTab] = useState('all');
  const [managing, setManaging] = useState(false);
  const nameOf = (id: string) => (id ? businesses.find(b => b.id === id)?.name ?? 'Momentum / general' : 'Momentum / general');
  return (
    <>
      <PageHead title="Letterhead & logos" sub="Every business’s letterhead, logos and brand files in one place. Download what you need."
        actions={<>
          <button className="btn" onClick={() => setManaging(true)}>Businesses</button>
          <button className="btn primary" onClick={() => d.add('brand')}>Add letterhead or logo</button>
        </>} />
      <Loaded state={list}>{data => {
        // Momentum / general first, then the businesses alphabetically; only those with files get a section.
        const known = new Set(businesses.map(b => b.id));
        const groupOf = (x: Doc) => (known.has(x.division) ? x.division : '');
        const groups = ['', ...businesses.map(b => b.id)].filter(g => data.docs.some(x => groupOf(x) === g));
        if (!groups.length) return <Empty>Nothing here yet. Select Add letterhead or logo to upload the first file.</Empty>;
        const shown = groups.includes(tab) ? tab : 'all';
        return <>
          {groups.length > 1 && <div className="tabs">{['all', ...groups].map(g => <button key={g || 'general'} className={g === shown ? 'on' : ''} onClick={() => setTab(g)}>{g === 'all' ? 'All' : nameOf(g)}</button>)}</div>}
          {groups.filter(g => shown === 'all' || g === shown).map(g => (
            <section className="card" key={g || 'general'}>
              <h3>{nameOf(g)}</h3>
              <div className="brand-grid">
                {data.docs.filter(x => groupOf(x) === g).sort((a, b) => BRAND_FILE_KINDS.indexOf(a.kind as never) - BRAND_FILE_KINDS.indexOf(b.kind as never) || a.title.localeCompare(b.title)).map(x => (
                  <div className="brand-item" key={x.id}>
                    <div className="brand-thumb">{x.fileName && PREVIEW.test(x.contentType ?? '') ? <img src={fileUrl(x)} alt={x.title} loading="lazy" /> : <span>{typeOf(x) || 'Box'}</span>}</div>
                    <div className="doc-title"><strong>{x.title}</strong></div>
                    <div className="muted" style={{ fontSize: 12 }}>{x.kind}{x.size ? ` · ${typeOf(x)} · ${sizeOf(x.size)}` : ''}</div>
                    {x.description && <div className="muted" style={{ fontSize: 12 }}>{x.description}</div>}
                    <DocActions d={x} admin={admin} canChange onEdit={() => d.edit(x)} onFile={() => d.upload(x)} onRemove={() => d.remove(x)} />
                  </div>
                ))}
              </div>
            </section>
          ))}
        </>;
      }}</Loaded>
      {managing && <BusinessesDialog businesses={businesses} admin={admin} onChange={reload} onClose={() => setManaging(false)} />}
      {d.dialogs}
    </>
  );
}

/** Add, rename and (administrators) delete the businesses letterhead and logos are grouped under. */
function BusinessesDialog({ businesses, admin, onChange, onClose }: { businesses: Business[]; admin: boolean; onChange: () => void; onClose: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState<Business | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Business | null>(null);
  return (
    <Modal title="Businesses" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Close</button><button className="btn primary" onClick={() => setEditing('new')}>Add business</button></>}>
      <p className="muted" style={{ marginTop: 0 }}>The businesses you can file letterhead and logos under. Add a new one here when you need it.{admin ? ' Deleting a business keeps its files: they move to Momentum / general.' : ' Only administrators can delete a business.'}</p>
      {!businesses.length ? <p className="muted">No businesses yet. Select Add business to add the first one.</p> : (
        <div className="tblwrap"><table>
          <thead><tr><th className="num">No.</th><th>Business</th><th className="num">Files</th><th /></tr></thead>
          <tbody>{businesses.map((b, i) => (
            <tr key={b.id}>
              <td className="num"><strong className="rowno">{i + 1}</strong></td>
              <td><strong>{b.name}</strong></td>
              <td className="num">{b.files}</td>
              <td><div className="acts-cell"><button className="btn sm" onClick={() => setEditing(b)}>Rename</button>{admin && <button className="btn sm danger" onClick={() => setDeleting(b)}>Delete</button>}</div></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {editing && <FormModal title={editing === 'new' ? 'Add business' : `Rename ${editing.name}`} size="narrow" submitLabel={editing === 'new' ? 'Add' : 'Save'} onClose={() => setEditing(null)}
        initial={editing === 'new' ? {} : { name: editing.name }} fields={[{ k: 'name', l: 'Business name', req: true, full: true, help: 'As it should appear on the Letterhead & logos page, e.g. "JD Law".' }]}
        onSubmit={async v => {
          if (editing === 'new') { await api.post('/api/library/businesses', { name: v.name }); toast('Business added.'); }
          else { await api.patch(`/api/library/businesses/${editing.id}`, { name: v.name, rev: editing.rev }); toast('Business renamed.'); }
          onChange();
        }} />}
      {deleting && <Confirm title={`Delete ${deleting.name}?`} label="Delete business" onClose={() => setDeleting(null)}
        text={deleting.files ? <>This deletes <strong>{deleting.name}</strong> from the list of businesses. Its {deleting.files} file{deleting.files === 1 ? '' : 's'} won’t be deleted: {deleting.files === 1 ? 'it moves' : 'they move'} to Momentum / general, where you can file {deleting.files === 1 ? 'it' : 'them'} under another business.</> : <>This deletes <strong>{deleting.name}</strong> from the list of businesses. It has no files.</>}
        onConfirm={async () => { const r = await api.del<{ moved: number }>(`/api/library/businesses/${deleting.id}`); toast(r.moved ? `Business deleted. ${r.moved} file${r.moved === 1 ? '' : 's'} moved to Momentum / general.` : 'Business deleted.'); onChange(); }} />}
    </Modal>
  );
}

type Staff = { id: string; name: string; codeName: string; title: string; role: string; email: string; phone: string; mobile: string; about: string; divisions: string[] };

export function StaffDirectory() {
  const { me, reloadMe } = useSession();
  const toast = useToast();
  const list = useLoad(() => api.get<{ staff: Staff[] }>('/api/staff'), []);
  const [editing, setEditing] = useState<Staff | null>(null);
  const [q, setQ] = useState('');
  const message = async (id: string) => { try { const r = await api.post<{ id: string }>('/api/chat/direct', { memberIds: [id] }); go(`messages/${r.id}`); } catch (e) { toast((e as Error).message); } };
  return (
    <>
      <PageHead title="Staff directory" sub="Everyone on the team, with how to reach them. Keep your own details current with Edit my details."
        actions={<button className="btn primary" onClick={() => setEditing(list.data?.staff.find(s => s.id === me.id) ?? null)} disabled={!list.data}>Edit my details</button>} />
      <div className="toolbar"><input type="search" placeholder="Search name, title or what they handle" value={q} onChange={e => setQ(e.target.value)} aria-label="Search staff" /></div>
      <Loaded state={list}>{data => {
        const people = data.staff.filter(s => !q || [s.codeName, s.name, s.title, s.about, s.email].join(' ').toLowerCase().includes(q.toLowerCase()));
        return !people.length ? <Empty>No one matches.</Empty> : (
          <div className="staff-grid">{people.map(s => (
            <section className="card staff-card" key={s.id}>
              <div className="staff-name"><span className="avatar" aria-hidden="true">{(s.codeName || s.name).split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase()}</span>
                <div><strong>{s.codeName || s.name}{s.id === me.id ? ' (you)' : ''}</strong>{s.codeName && <div className="muted" style={{ fontSize: 12 }}>{s.name}</div>}<div className="muted">{s.title || s.role}</div></div></div>
              {s.about && <p style={{ margin: '10px 0 0' }}>{s.about}</p>}
              <dl className="staff-dl">
                <dt>Email</dt><dd><a href={`mailto:${s.email}`}>{s.email}</a></dd>
                {s.phone && <><dt>Phone</dt><dd><a href={`tel:${s.phone.replace(/[^\d+]/g, '')}`}>{s.phone}</a></dd></>}
                {s.mobile && <><dt>Mobile</dt><dd><a href={`tel:${s.mobile.replace(/[^\d+]/g, '')}`}>{s.mobile}</a></dd></>}
              </dl>
              {s.id !== me.id && <button className="btn sm" style={{ marginTop: 10 }} onClick={() => message(s.id)}>Message</button>}
            </section>
          ))}</div>
        );
      }}</Loaded>
      {editing && <FormModal title="My details" size="narrow" onClose={() => setEditing(null)} initial={{ ...editing, starSign: me.starSign ?? '' }}
        note="Everyone with Momentum access can see these in the staff directory, except your star sign."
        fields={[
          { k: 'title', l: 'Your title', req: true, full: true },
          { k: 'codeName', l: 'Code name', help: 'Just for fun: shown instead of your name in the directory and in messages. Leave empty to use your name.' },
          { k: 'starSign', l: 'Star sign', t: 'select', blank: 'Not chosen', o: STAR_SIGNS.map(x => [x.id, `${x.name} (${x.dates})`] as [string, string]), help: 'For your daily horoscope on the Overview.' },
          { k: 'phone', l: 'Work phone', t: 'tel', help: 'Include an extension if you have one.' },
          { k: 'mobile', l: 'Mobile', t: 'tel', help: 'Optional.' },
          { k: 'about', l: 'What you handle', t: 'textarea', rows: 3, help: 'So people know who to ask, e.g. "Intake, PNCs and booking consults".' },
        ]}
        onSubmit={async v => { await api.patch('/api/me', { title: v.title, codeName: v.codeName ?? '', starSign: v.starSign ?? '', phone: v.phone ?? '', mobile: v.mobile ?? '', about: v.about ?? '' }); toast('Details saved.'); list.reload(); reloadMe(); }} />}
    </>
  );
}
