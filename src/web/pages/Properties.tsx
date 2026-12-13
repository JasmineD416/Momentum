import { useState } from 'react';
import { CURRENCIES } from '../../shared/constants';
import { api } from '../api';
import { fmtDate, money } from '../format';
import { go, href } from '../router';
import { DataTable, DefList, Ext, FormModal, Loaded, PageHead, Status, useLoad, useToast, type Field, type Values } from '../ui';
import { DeleteRecord } from '../DeleteRecord';

type Property = { number?: number | null;
  id: string; name: string; address: string; ownership: string; currency: string;
  purchaseDate: string; purchasePriceCents: number | null; soldDate: string; soldPriceCents: number | null;
  pmName: string; pmAddress: string; pmEmail: string; pmPhone: string; craBusinessNumber: string; taxMunicipality: string; rollNumber: string;
  mortgageCompany: string; loanNumber: string; insurer: string; policyNumber: string;
  status: string; notes: string; rev: number; currentTenants?: number;
};
type Tenant = { number?: number | null;
  id: string; name: string; unit: string; email: string; phone: string; emergencyContact: string; leaseStart: string; leaseEnd: string;
  rentCents: number | null; rentFrequency: string; rentDueDay: string; depositCents: number | null; leaseLink: string; leaseNotes: string; status: string; rev: number;
};
type ProviderLite = { number?: number | null; id: string; name: string; organization: string; role: string; email: string; phone: string; city: string; status: string };
const amount = (c: number | null, cur: string) => (c === null || c === undefined ? '' : money(c, cur));
const mail = (e: string) => (e ? <a href={`mailto:${e}`}>{e}</a> : '');
const tel = (p: string) => (p ? <a href={`tel:${p.replace(/[^\d+]/g, '')}`}>{p}</a> : '');

const PROPERTY_FIELDS: Field[] = [
  { k: 'h1', l: 'Property', t: 'h' },
  { k: 'name', l: 'Property name', req: true, help: 'A short name, e.g. "Queen St duplex".' },
  { k: 'sold', l: 'Sold', t: 'check', cl: 'This property has been sold', help: 'Moves it from Current to Former.' },
  { k: 'address', l: 'Address', req: true, full: true },
  { k: 'ownership', l: 'Ownership', full: true, help: 'Who holds title, e.g. "JD Holdings Inc. (100%)" or "Jasmine Daya and spouse, joint tenants".' },
  { k: 'h2', l: 'Purchase and sale', t: 'h' },
  { k: 'currency', l: 'Currency', t: 'select', blank: false, o: CURRENCIES },
  { k: 'purchaseDate', l: 'Purchase date', t: 'date' }, { k: 'purchasePriceCents', l: 'Purchase price', t: 'money', nullable: true },
  { k: 'soldDate', l: 'Sold date', t: 'date' }, { k: 'soldPriceCents', l: 'Sold price', t: 'money', nullable: true },
  { k: 'h3', l: 'Property manager', t: 'h' },
  { k: 'pmName', l: 'Name' }, { k: 'pmPhone', l: 'Phone', t: 'tel' }, { k: 'pmEmail', l: 'Email', t: 'email' }, { k: 'pmAddress', l: 'Address', full: true },
  { k: 'h4', l: 'Tax, mortgage and insurance', t: 'h' },
  { k: 'taxMunicipality', l: 'Tax municipality', help: 'The municipality that sends the property tax bill, e.g. City of Toronto.' }, { k: 'rollNumber', l: 'Roll number', help: 'The assessment roll number on the tax bill.' },
  { k: 'craBusinessNumber', l: 'CRA business number', help: '9 digits, optionally with the program account, e.g. 123456789 RT0001.' },
  { k: 'mortgageCompany', l: 'Mortgage company' }, { k: 'loanNumber', l: 'Loan number' },
  { k: 'insurer', l: 'Insurer' }, { k: 'policyNumber', l: 'Policy number' },
  { k: 'notes', l: 'Notes', t: 'textarea' },
];

/** Money boxes here are optional; an empty box is sent as null ("not recorded"), not $0.00. */
const moneyPayload = (fields: Field[], v: Values) => Object.fromEntries(fields.filter(f => f.t === 'money').map(f => [f.k, v[f.k] ?? null]));

const isFormer = (p: { status: string }) => p.status !== 'Active';

/** The status saved for a property: ticking Sold moves it to Former (an old Archived property stays Archived). */
const statusFor = (sold: boolean, was?: string) => (!sold ? 'Active' : was === 'Archived' ? 'Archived' : 'Sold');

function propertyPayload(v: Values, status: string) {
  return {
    name: v.name, address: v.address, ownership: v.ownership ?? '', currency: v.currency, status,
    purchaseDate: v.purchaseDate ?? '', soldDate: v.soldDate ?? '',
    ...moneyPayload(PROPERTY_FIELDS, v),
    pmName: v.pmName ?? '', pmAddress: v.pmAddress ?? '', pmEmail: v.pmEmail ?? '', pmPhone: v.pmPhone ?? '',
    taxMunicipality: v.taxMunicipality ?? '', rollNumber: v.rollNumber ?? '', craBusinessNumber: v.craBusinessNumber ?? '', mortgageCompany: v.mortgageCompany ?? '', loanNumber: v.loanNumber ?? '',
    insurer: v.insurer ?? '', policyNumber: v.policyNumber ?? '', notes: v.notes ?? '',
  };
}

function PropertyForm({ editing, onClose, onSaved }: { editing: Property | 'new'; onClose: () => void; onSaved: (id: string) => void }) {
  const toast = useToast();
  const initial: Values = editing === 'new' ? { sold: false, currency: 'CAD' } : { ...editing, sold: isFormer(editing) };
  return (
    <FormModal title={editing === 'new' ? 'Add property' : 'Edit property'} onClose={onClose} initial={initial} fields={PROPERTY_FIELDS}
      note={editing !== 'new' ? <DeleteRecord type="property" id={editing.id} onDone={() => { location.hash = href('properties'); }} /> : undefined}
      onSubmit={async v => {
        if (!v.sold && (v.soldDate || (v.soldPriceCents !== null && v.soldPriceCents !== undefined))) throw new Error('Tick Sold, or clear the sold date and price.');
        const payload = propertyPayload(v, statusFor(!!v.sold, editing === 'new' ? undefined : editing.status));
        if (editing === 'new') { const r = await api.post<{ id: string }>('/api/properties', payload); toast('Property added.'); onSaved(r.id); }
        else { await api.patch(`/api/properties/${editing.id}`, { ...payload, rev: editing.rev }); toast('Property saved.'); onSaved(editing.id); }
      }} />
  );
}

/** Properties › Current (not sold) and Properties › Former (sold). */
export function Properties({ former = false }: { former?: boolean }) {
  const list = useLoad(() => api.get<{ properties: Property[] }>('/api/properties'), []);
  const [adding, setAdding] = useState(false);
  return (
    <>
      <PageHead title={former ? 'Former properties' : 'Current properties'}
        sub={former ? 'Properties that have been sold. To move one back to Current, edit it and untick Sold.'
          : 'Each property with its ownership, purchase and sale, manager, mortgage and insurance, plus its tenants. When one is sold, edit it and tick Sold to move it to Former. Service providers and other people are in Properties › Contacts.'}
        actions={!former && <button className="btn primary" onClick={() => setAdding(true)}>Add property</button>} />
      <Loaded state={list}>{d => (
        <DataTable rows={d.properties.filter(p => isFormer(p) === former)} rowKey={p => p.id} no={p => p.number}
          empty={former ? 'No sold properties yet.' : 'No current properties. Select Add property to create one.'}
          search={{ placeholder: 'Search name, address, owner, manager', text: p => [p.name, p.address, p.ownership, p.pmName, p.mortgageCompany, p.insurer].join(' ') }}
          columns={[
            { label: 'Property', render: p => <><a href={href(`property/${p.id}`)}><strong>{p.name}</strong></a><div className="muted">{p.address}</div></> },
            { label: 'Ownership', render: p => p.ownership || '—' },
            { label: 'Purchased', render: p => p.purchaseDate ? <>{fmtDate(p.purchaseDate)}<div className="muted">{amount(p.purchasePriceCents, p.currency)}</div></> : '—' },
            ...(former ? [
              { label: 'Sold', render: (p: Property) => p.soldDate || p.soldPriceCents !== null ? <>{fmtDate(p.soldDate) || '—'}<div className="muted">{amount(p.soldPriceCents, p.currency)}</div></> : '—' },
              { label: 'Status', render: (p: Property) => <Status s={p.status} /> },
            ] : [
              { label: 'Manager', render: (p: Property) => p.pmName || '—' },
              { label: 'Tenants', num: true, render: (p: Property) => p.currentTenants ?? 0 },
            ]),
          ]} />
      )}</Loaded>
      {adding && <PropertyForm editing="new" onClose={() => setAdding(false)} onSaved={id => go(`property/${id}`)} />}
    </>
  );
}

const TENANT_FIELDS: Field[] = [
  { k: 'h1', l: 'Tenant', t: 'h' },
  { k: 'name', l: 'Tenant name', req: true }, { k: 'unit', l: 'Unit' },
  { k: 'email', l: 'Email', t: 'email' }, { k: 'phone', l: 'Phone', t: 'tel' },
  { k: 'emergencyContact', l: 'Emergency contact', full: true, help: 'Name and phone number.' },
  { k: 'h2', l: 'Lease', t: 'h' },
  { k: 'leaseStart', l: 'Lease start', t: 'date' }, { k: 'leaseEnd', l: 'Lease end', t: 'date', help: 'Leave empty for month-to-month.' },
  { k: 'rentCents', l: 'Rent', t: 'money', nullable: true }, { k: 'rentFrequency', l: 'Rent is paid', t: 'select', blank: false, o: ['Monthly', 'Weekly', 'Bi-weekly', 'Yearly'] },
  { k: 'rentDueDay', l: 'Rent due', help: 'e.g. "1st of the month".' }, { k: 'depositCents', l: 'Deposit held', t: 'money', nullable: true },
  { k: 'leaseLink', l: 'Signed lease (Box link)', t: 'url', full: true, help: 'Paste the Box link to the signed lease, starting https://' },
  { k: 'leaseNotes', l: 'Lease details and notes', t: 'textarea' },
  { k: 'status', l: 'Status', t: 'select', blank: false, o: ['Current', 'Former'] },
];

export function PropertyDetail({ id }: { id: string }) {
  const toast = useToast();
  const data = useLoad(() => api.get<{ property: Property; tenants: Tenant[]; contacts: ProviderLite[] }>(`/api/properties/${id}`), [id]);
  const [editing, setEditing] = useState(false);
  const [tenant, setTenant] = useState<Tenant | 'new' | null>(null);
  const [showFormer, setShowFormer] = useState(false);
  return (
    <Loaded state={data}>{({ property: p, tenants, contacts }) => (
      <>
        <PageHead title={p.name} sub={p.address} crumb={<a href={href(isFormer(p) ? 'properties/former' : 'properties')}>← {isFormer(p) ? 'Former' : 'Current'} properties</a>}
          actions={<>
            <label className="chk sold-toggle"><input type="checkbox" checked={isFormer(p)} onChange={async e => {
              const sold = e.target.checked;
              if (!sold && (p.soldDate || p.soldPriceCents !== null)) { toast('Edit the property and clear the sold date and price to move it back to Current.'); return; }
              try { await api.patch(`/api/properties/${p.id}`, { ...propertyPayload(p, statusFor(sold, p.status)), rev: p.rev }); toast(sold ? 'Marked as sold. It’s now under Former.' : 'Moved back to Current.'); data.reload(); }
              catch (x) { toast((x as Error).message); }
            }} /> Sold</label>
            <button className="btn" onClick={() => setEditing(true)}>Edit property</button>
          </>} />

        <section className="card">
          <h3>Details <Status s={p.status} /></h3>
          <DefList items={[
            ['Ownership', p.ownership],
            ['Purchased', p.purchaseDate ? `${fmtDate(p.purchaseDate)}${p.purchasePriceCents !== null ? ' for ' + amount(p.purchasePriceCents, p.currency) : ''}` : amount(p.purchasePriceCents, p.currency)],
            ['Sold', p.soldDate ? `${fmtDate(p.soldDate)}${p.soldPriceCents !== null ? ' for ' + amount(p.soldPriceCents, p.currency) : ''}` : amount(p.soldPriceCents, p.currency)],
            ['Tax municipality', p.taxMunicipality], ['Roll number', p.rollNumber],
            ['CRA business number', p.craBusinessNumber],
            ['Mortgage company', p.mortgageCompany], ['Loan number', p.loanNumber],
            ['Insurer', p.insurer], ['Policy number', p.policyNumber],
          ]} />
          <h4 style={{ margin: '16px 0 6px' }}>Property manager</h4>
          <DefList items={[['Name', p.pmName], ['Phone', tel(p.pmPhone)], ['Email', mail(p.pmEmail)], ['Address', p.pmAddress]]} />
          {p.notes && <><h4 style={{ margin: '16px 0 6px' }}>Notes</h4><p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{p.notes}</p></>}
        </section>

        <label className="chk" style={{ margin: '4px 0 10px' }}><input type="checkbox" checked={showFormer} onChange={e => setShowFormer(e.target.checked)} /> Show former tenants</label>

        <section className="card">
          <h3>Tenants <button className="btn sm primary" onClick={() => setTenant('new')}>Add tenant</button></h3>
          <DataTable rows={tenants.filter(t => showFormer || t.status === 'Current')} rowKey={t => t.id} no={t => t.number} empty="No tenants recorded for this property."
            columns={[
              { label: 'Tenant', render: t => <><strong>{t.name}</strong>{t.unit && <div className="muted">Unit {t.unit}</div>}</> },
              { label: 'Contact', render: t => <>{mail(t.email) || '—'}<div className="muted">{tel(t.phone)}</div></> },
              { label: 'Lease', render: t => t.leaseStart || t.leaseEnd ? <>{fmtDate(t.leaseStart)} – {t.leaseEnd ? fmtDate(t.leaseEnd) : 'month-to-month'}</> : '—' },
              { label: 'Rent', render: t => t.rentCents !== null ? <>{amount(t.rentCents, p.currency)}<div className="muted">{t.rentFrequency}{t.rentDueDay ? `, due ${t.rentDueDay}` : ''}</div></> : '—' },
              { label: 'Deposit', render: t => amount(t.depositCents, p.currency) || '—' },
              { label: 'Lease file', render: t => <Ext href={t.leaseLink} /> },
              { label: 'Status', render: t => <Status s={t.status} /> },
              { label: '', render: t => <div className="acts-cell"><button className="btn sm" onClick={() => setTenant(t)}>Edit</button></div> },
            ]} />
        </section>

        <section className="card">
          <h3>Service providers <a className="btn sm" href={href('contacts/properties')}>Properties contacts</a></h3>
          <DataTable rows={contacts} rowKey={x => x.id} no={x => x.number} empty="No contacts are linked to this property yet. In Properties › Contacts, edit a contact and tick this property under Properties."
            columns={[
              { label: 'Name', render: x => <><strong>{x.name}</strong>{x.status === 'Archived' && <span className="muted"> · archived</span>}<div className="muted">{x.organization}</div></> },
              { label: 'Service', render: x => x.role || '—' },
              { label: 'City', render: x => x.city ? <strong>{x.city}</strong> : '—' },
              { label: 'Contact', render: x => <>{mail(x.email) || '—'}<div className="muted">{tel(x.phone)}</div></> },
            ]} />
        </section>

        {editing && <PropertyForm editing={p} onClose={() => setEditing(false)} onSaved={() => data.reload()} />}

        {tenant && <FormModal title={tenant === 'new' ? 'Add tenant' : 'Edit tenant'} onClose={() => setTenant(null)}
          initial={tenant === 'new' ? { status: 'Current', rentFrequency: 'Monthly' } : tenant} fields={TENANT_FIELDS}
          note={tenant !== 'new' ? <DeleteRecord type="tenant" id={tenant.id} onDone={() => { setTenant(null); data.reload(); }} /> : undefined}
          onSubmit={async v => {
            const payload = {
              name: v.name, unit: v.unit ?? '', email: v.email ?? '', phone: v.phone ?? '', emergencyContact: v.emergencyContact ?? '',
              leaseStart: v.leaseStart ?? '', leaseEnd: v.leaseEnd ?? '', ...moneyPayload(TENANT_FIELDS, v),
              rentFrequency: v.rentFrequency, rentDueDay: v.rentDueDay ?? '', leaseLink: v.leaseLink ?? '', leaseNotes: v.leaseNotes ?? '', status: v.status,
            };
            if (tenant === 'new') await api.post(`/api/properties/${p.id}/tenants`, payload);
            else await api.patch(`/api/properties/${p.id}/tenants/${tenant.id}`, { ...payload, rev: tenant.rev });
            toast('Tenant saved.'); data.reload();
          }} />}
      </>
    )}</Loaded>
  );
}
