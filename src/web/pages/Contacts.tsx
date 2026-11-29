import { useRef, useState } from 'react';
import { divisionName } from '../../shared/constants';
import { api, ApiError } from '../api';
import { businessToday, fmtDate } from '../format';
import { memberOptions, useSession } from '../session';
import { DataTable, FormModal, Loaded, PageHead, Status, useLoad, useToast } from '../ui';

type Contact = { id: string; division: string; name: string; organization: string; role: string; email: string; phone: string; city: string; ownerId: string | null; ownerName: string | null; nextAction: string; followUp: string; status: string; notes: string; rev: number; propertyIds?: string[] };
type PropertyLite = { id: string; name: string; status: string };

export function DivisionContacts({ division }: { division: string }) {
  const { me, members } = useSession();
  const toast = useToast();
  const list = useLoad(() => api.get<{ contacts: Contact[] }>(`/api/contacts?division=${encodeURIComponent(division)}`), [division]);
  const [editing, setEditing] = useState<Contact | 'new' | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [forProperty, setForProperty] = useState('');
  const confirmed = useRef(false);
  const name = divisionName(division), today = businessToday();
  /** Properties contacts (service providers, trades, utilities and so on) are found by city, so it gets its own bold column. */
  const withCity = division === 'properties';
  // Properties contacts are tagged with the properties they work on (current ones first, sold ones marked).
  const props = useLoad(() => (withCity ? api.get<{ properties: PropertyLite[] }>('/api/properties') : Promise.resolve({ properties: [] as PropertyLite[] })), [withCity]);
  const allProps = [...(props.data?.properties ?? [])].sort((a, b) => Number(a.status !== 'Active') - Number(b.status !== 'Active') || a.name.localeCompare(b.name));
  const propName = new Map(allProps.map(x => [x.id, x.name]));
  const propNames = (c: Contact) => (c.propertyIds ?? []).map(id => propName.get(id)).filter(Boolean) as string[];
  const propOptions: [string, string][] = allProps.map(x => [x.id, x.status === 'Active' ? x.name : `${x.name} (sold)`]);
  const sub = division === 'jdco' ? 'People the firm works with, such as doctors, adjusters and other lawyers. Clients have their own directory.' : withCity ? 'Service providers, trades, utilities and other people for the properties. Only staff with Properties access can see them.' : `Contacts for ${name}. Only staff with access to this division can see them.`;
  return (
    <>
      <PageHead title={`${name} contacts`} sub={sub} actions={<button className="btn primary" onClick={() => { confirmed.current = false; setEditing('new'); }}>Add contact</button>} />
      <Loaded state={list}>{d => {
        const rows = d.contacts.filter(c => (showArchived || c.status !== 'Archived') && (!forProperty || (c.propertyIds ?? []).includes(forProperty)));
        return (
          <>
            <div className="toolbar">
              <label className="chk"><input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} /> Show archived</label>
              {withCity && !!allProps.length && <select value={forProperty} onChange={e => setForProperty(e.target.value)} aria-label="Show contacts for a property">
                <option value="">All properties</option>{propOptions.map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select>}
            </div>
            <DataTable rows={rows} rowKey={c => c.id} empty={`No ${name} contacts yet. Select Add contact to create the first one.`}
              search={{ placeholder: withCity ? 'Search name, city, company, service' : 'Search name, email, organization', text: c => [c.name, c.email, c.organization, c.role, c.phone, c.city, c.notes, ...propNames(c)].join(' ') }}
              columns={[
                { label: 'Name', render: c => <><strong>{c.name}</strong><div className="muted">{c.email}</div></> },
                ...(withCity ? [{ label: 'City', render: (c: Contact) => c.city ? <strong className="city">{c.city}</strong> : '—' }] : []),
                { label: withCity ? 'Company' : 'Organization', render: c => <>{c.organization || '—'}{c.role && <div className="muted">{c.role}</div>}</> },
                ...(withCity ? [{ label: 'Properties', render: (c: Contact) => propNames(c).length ? <div className="tags">{propNames(c).map(n => <span key={n} className="pill">{n}</span>)}</div> : <span className="muted">—</span> }] : []),
                { label: 'Phone', render: c => c.phone || '—' }, { label: 'Owner', render: c => c.ownerName ?? '—' },
                { label: 'Next action', render: c => c.nextAction ? <>{c.nextAction}<div className="muted" style={c.followUp && c.followUp < today ? { color: 'var(--bad)' } : undefined}>{fmtDate(c.followUp)}</div></> : '—' },
                { label: 'Status', render: c => <Status s={c.status} /> },
                { label: '', render: c => <div className="acts-cell"><button className="btn sm" onClick={() => { confirmed.current = false; setEditing(c); }}>Edit</button></div> },
              ]} />
          </>
        );
      }}</Loaded>
      {editing && <FormModal title={editing === 'new' ? `Add ${name} contact` : 'Edit contact'} onClose={() => setEditing(null)}
        initial={editing === 'new' ? { ownerId: me.id, status: 'Active', propertyIds: forProperty ? [forProperty] : [] } : { ...editing, propertyIds: editing.propertyIds ?? [] }}
        fields={[
          { k: 'name', l: 'Name', req: true }, { k: 'organization', l: withCity ? 'Company' : 'Organization' }, { k: 'role', l: withCity ? 'Service or role' : 'Role or title', help: withCity ? 'e.g. "Plumber", "Snow removal", "Hydro".' : undefined },
          { k: 'email', l: 'Email', t: 'email' }, { k: 'phone', l: 'Phone', t: 'tel' },
          ...(withCity ? [{ k: 'city', l: 'City' }, { k: 'propertyIds', l: 'Properties', t: 'multi' as const, o: propOptions, help: propOptions.length ? 'Tick every property this contact works on.' : 'Add properties first under Properties › Current.' }] : []),
          { k: 'ownerId', l: 'Staff owner', t: 'select', o: memberOptions(members, division) },
          { k: 'nextAction', l: 'Next action' }, { k: 'followUp', l: 'Follow-up date', t: 'date' },
          { k: 'status', l: 'Status', t: 'select', blank: false, o: ['Active', 'Archived'] }, { k: 'notes', l: 'Notes', t: 'textarea' },
        ]}
        onSubmit={async v => {
          const payload = { division, name: v.name, organization: v.organization ?? '', role: v.role ?? '', email: v.email ?? '', phone: v.phone ?? '', city: v.city ?? '', ownerId: v.ownerId || null, nextAction: v.nextAction ?? '', followUp: v.followUp ?? '', status: v.status, notes: v.notes ?? '', confirmDuplicate: confirmed.current, ...(withCity ? { propertyIds: v.propertyIds ?? [] } : {}) };
          try {
            if (editing === 'new') await api.post('/api/contacts', payload); else await api.patch(`/api/contacts/${editing.id}`, { ...payload, rev: editing.rev });
          } catch (e) {
            if (e instanceof ApiError && e.status === 409 && !confirmed.current && /already uses/.test(e.message)) { confirmed.current = true; throw new Error(`${e.message} Select Save again to confirm.`); }
            throw e;
          }
          toast('Contact saved.'); list.reload();
        }} />}
    </>
  );
}
