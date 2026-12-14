import { useRef, useState } from 'react';
import { divisionName, EA_KIDS } from '../../shared/constants';
import { api, ApiError } from '../api';
import { DataTable, FormModal, Loaded, PageHead, Status, useLoad, useToast } from '../ui';
import { DeleteRecord } from '../DeleteRecord';

type Contact = { id: string; number: number | null; division: string; name: string; organization: string; role: string; email: string; phone: string; address?: string; city: string; ownerId: string | null; ownerName: string | null; nextAction: string; followUp: string; status: string; notes: string; rev: number; propertyIds?: string[]; children?: string[] };
type PropertyLite = { id: string; name: string; status: string };

/** A division's contacts. JD (EA Access) has two lists: Contacts – JD Personal (the main list) and Contacts – Kiddies (`list="kids"`), whose contacts name the children they're for. */
export function DivisionContacts({ division, list: which = '' }: { division: string; list?: '' | 'kids' }) {
  const toast = useToast();
  const kidsList = which === 'kids';
  const list = useLoad(() => api.get<{ contacts: Contact[] }>(`/api/contacts?division=${encodeURIComponent(division)}${kidsList ? '&list=kids' : ''}`), [division, which]);
  const [forChild, setForChild] = useState('');
  const [editing, setEditing] = useState<Contact | 'new' | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [forProperty, setForProperty] = useState('');
  const confirmed = useRef(false);
  const name = divisionName(division);
  /** Contacts – JD Personal: the main JD (EA Access) list. Each contact has a description or service and an address, and the list shows the service and city so people can be picked out quickly. */
  const personal = division === 'ea' && !kidsList;
  const title = kidsList ? `${name} contacts – Kiddies` : personal ? 'Contacts – JD Personal' : `${name} contacts`;
  /** Properties contacts (service providers, trades, utilities and so on) are found by city, so it gets its own bold column. */
  const withCity = division === 'properties';
  const showCity = withCity || personal;
  // Properties contacts are tagged with the properties they work on (current ones first, sold ones marked).
  const props = useLoad(() => (withCity ? api.get<{ properties: PropertyLite[] }>('/api/properties') : Promise.resolve({ properties: [] as PropertyLite[] })), [withCity]);
  const allProps = [...(props.data?.properties ?? [])].sort((a, b) => Number(a.status !== 'Active') - Number(b.status !== 'Active') || a.name.localeCompare(b.name));
  const propName = new Map(allProps.map(x => [x.id, x.name]));
  const propNames = (c: Contact) => (c.propertyIds ?? []).map(id => propName.get(id)).filter(Boolean) as string[];
  const propOptions: [string, string][] = allProps.map(x => [x.id, x.status === 'Active' ? x.name : `${x.name} (sold)`]);
  const sub = personal ? 'JD (EA Access) contacts: service providers, appointments, deliveries and so on. The Service and City columns help you find the right one quickly. Kiddies contacts are kept separately.' : kidsList ? 'Contacts for the children: doctors, schools, coaches, activities and so on. Each one says which child or children it is for. Kept apart from the other JD (EA Access) contacts.' : division === 'jdco' ? 'People the firm works with, such as doctors, adjusters and other lawyers. Clients have their own directory.' : withCity ? 'Service providers, trades, utilities and other people for the properties. Only staff with Properties access can see them.' : `Contacts for ${name}. Only staff with access to this division can see them.`;
  return (
    <>
      <PageHead title={title} sub={sub} actions={<button className="btn primary" onClick={() => { confirmed.current = false; setEditing('new'); }}>Add contact</button>} />
      <Loaded state={list}>{d => {
        const rows = d.contacts.filter(c => (showArchived || c.status !== 'Archived') && (!forProperty || (c.propertyIds ?? []).includes(forProperty)) && (!forChild || (c.children ?? []).includes(forChild)));
        return (
          <>
            <div className="toolbar">
              <label className="chk"><input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} /> Show archived</label>
              {withCity && !!allProps.length && <select value={forProperty} onChange={e => setForProperty(e.target.value)} aria-label="Show contacts for a property">
                <option value="">All properties</option>{propOptions.map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select>}
              {kidsList && <select value={forChild} onChange={e => setForChild(e.target.value)} aria-label="Show contacts for a child">
                <option value="">All children</option>{EA_KIDS.map(k => <option key={k}>{k}</option>)}</select>}
            </div>
            <DataTable rows={rows} rowKey={c => c.id} sort={c => c.name} empty={kidsList ? 'No Kiddies contacts yet. Select Add contact to create the first one.' : personal ? 'No JD Personal contacts yet. Select Add contact to create the first one.' : `No ${name} contacts yet. Select Add contact to create the first one.`}
              search={{ placeholder: showCity ? 'Search name, city, company, service' : 'Search name, email, organization', text: c => [c.name, c.email, c.organization, c.role, c.phone, c.address ?? '', c.city, c.notes, ...propNames(c), ...(c.children ?? [])].join(' ') }}
              columns={[
                { label: 'Name', render: c => <><strong>{c.name}</strong><div className="muted">{c.email}</div></> },
                ...(kidsList ? [{ label: 'For', render: (c: Contact) => <div className="tags">{(c.children ?? []).map(k => <span key={k} className="pill">{k}</span>)}</div> }] : []),
                ...(personal ? [{ label: 'Service', render: (c: Contact) => c.role ? <strong>{c.role}</strong> : <span className="muted">—</span> }] : []),
                ...(showCity ? [{ label: 'City', render: (c: Contact) => c.city ? <strong className="city">{c.city}</strong> : '—' }] : []),
                { label: withCity ? 'Company' : 'Organization', render: c => <>{c.organization || '—'}{!personal && c.role && <div className="muted">{c.role}</div>}</> },
                ...(withCity ? [{ label: 'Properties', render: (c: Contact) => propNames(c).length ? <div className="tags">{propNames(c).map(n => <span key={n} className="pill">{n}</span>)}</div> : <span className="muted">—</span> }] : []),
                { label: 'Phone', render: c => c.phone || '—' },
                { label: 'Status', render: c => <Status s={c.status} /> },
                { label: '', render: c => <div className="acts-cell"><button className="btn sm" onClick={() => { confirmed.current = false; setEditing(c); }}>Edit</button></div> },
              ]} />
          </>
        );
      }}</Loaded>
      {editing && <FormModal title={editing === 'new' ? (kidsList ? 'Add Kiddies contact' : personal ? 'Add JD Personal contact' : `Add ${name} contact`) : 'Edit contact'} onClose={() => setEditing(null)}
        initial={editing === 'new' ? { status: 'Active', propertyIds: forProperty ? [forProperty] : [], children: forChild ? [forChild] : [] } : { ...editing, propertyIds: editing.propertyIds ?? [], children: editing.children ?? [] }}
        note={editing !== 'new' ? <DeleteRecord type="contact" id={editing.id} onDone={() => { setEditing(null); list.reload(); }} /> : undefined}
        fields={[
          { k: 'name', l: 'Name', req: true },
          ...(kidsList ? [{ k: 'children', l: 'For which child or children', t: 'multi' as const, o: [...EA_KIDS], help: 'Tick every child this contact is for.' }] : []),
          { k: 'organization', l: withCity ? 'Company' : 'Organization' }, personal ? { k: 'role', l: 'Description or service', help: 'Shown in the list as Service, e.g. "Dentist", "Dry cleaner", "Car service".' } : { k: 'role', l: withCity ? 'Service or role' : 'Role or title', help: withCity ? 'e.g. "Plumber", "Snow removal", "Hydro".' : undefined },
          { k: 'email', l: 'Email', t: 'email' }, { k: 'phone', l: 'Phone', t: 'tel' },
          ...(personal ? [{ k: 'address', l: 'Address', t: 'textarea' as const, help: 'Street address, unit and postal code.' }, { k: 'city', l: 'City', help: 'Shown in the list.' }] : []),
          ...(withCity ? [{ k: 'city', l: 'City' }, { k: 'propertyIds', l: 'Properties', t: 'multi' as const, o: propOptions, help: propOptions.length ? 'Tick every property this contact works on.' : 'Add properties first under Properties › Current.' }] : []),
          { k: 'status', l: 'Status', t: 'select', blank: false, o: ['Active', 'Archived'] }, { k: 'notes', l: 'Notes', t: 'textarea' },
        ]}
        onSubmit={async v => {
          if (kidsList && !(v.children ?? []).length) throw new Error('Choose which child or children this contact is for.');
          const payload = { division, ...(kidsList ? { list: 'kids', children: v.children } : {}), name: v.name, organization: v.organization ?? '', role: v.role ?? '', email: v.email ?? '', phone: v.phone ?? '', address: v.address ?? '', city: v.city ?? '', status: v.status, notes: v.notes ?? '', confirmDuplicate: confirmed.current, ...(withCity ? { propertyIds: v.propertyIds ?? [] } : {}) };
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
