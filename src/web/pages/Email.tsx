import { useState } from 'react';
import { parseCsv } from '../../shared/csv';
import { CONSENT_BASES, IMPORT_ALIASES, IMPORT_CHUNK, IMPORT_COLUMNS, REVIEW_BASES, basisLabel, type Sender } from '../../shared/email';
import { api, ApiError } from '../api';
import { DeleteRecord } from '../DeleteRecord';
import { businessToday, fmtDate, fmtDateTime } from '../format';
import { go, href } from '../router';
import { isAdmin, useSession } from '../session';
import { Confirm, DataTable, DefList, Empty, FormModal, Loaded, Modal, PageHead, Pill, Status, useLoad, useToast } from '../ui';
import { BrandSelect, consentBody, consentFields, n, nameOf, useBrands } from './emailShared';
import { CustomFieldsCard, CustomValues } from './EmailMore';

type SenderRow = Sender & { warmup: { startDate: string; firstDay: number; growth: number } | null; dailyLimit: number; rev: number; contactLine: string; privacyUrl: string; configurationSet: string; clickTracking: number; openTracking: number; requiresLicenseeApproval: number; identityStatus: string; identityCheckedAt: string | null };
type BrandRow = {
  id: string; name: string; status: string; legalName: string; frequencyDays: number; licenseeIds: string[]; rev: number; canReview: boolean;
  sender: SenderRow | null; dailyLimit: number; maxDailyLimit: number; sentToday: number; subscribed: number; unsubscribed: number; expired: number; expiring: number; needsReview: number;
};
type Overview = { providerReady: boolean; suppressed: number | null; canSend: boolean; brands: BrandRow[] };
const BRAND_STATUS: Record<string, string> = { 'Setting up': 'warn', Active: 'ok', Paused: 'bad', Retired: '' };

export const SetupBanner = () => <p className="warnbox">Email sending isn’t switched on yet. You can build lists and write mailings now; sending starts once Amazon SES is connected (GO-LIVE.md, “Email sending”).</p>;

/** Links between the email screens. */
export function EmailNav({ active }: { active: string }) {
  const tabs: [string, string][] = [['email', 'Lists'], ['email-review', 'Review queue'], ['email-segments', 'Segments'], ['email-templates', 'Templates'], ['email-images', 'Images'], ['email-forms', 'Sign-up forms'],
    ['mailings', 'Mailings'], ['email-automations', 'Automations'], ['email-replies', 'Replies'], ['email-calendar', 'Calendar'], ['email-analytics', 'Analytics']];
  return <div className="toolbar" style={{ gap: 6, flexWrap: 'wrap' }}>{tabs.map(([p, l]) => <a key={p} className={`btn sm${p === active ? ' primary' : ' ghost'}`} href={href(p)}>{l}</a>)}</div>;
}
/* ---------------- Sender and brand settings ---------------- */
function SenderForm({ brand, onClose, onSaved }: { brand: BrandRow; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const s = brand.sender;
  return (
    <FormModal title={`${brand.name} sender`} onClose={onClose}
      initial={s ? { ...s, clickTracking: !!s.clickTracking, openTracking: !!s.openTracking, requiresLicenseeApproval: !!s.requiresLicenseeApproval, warmupOn: !!s.warmup, warmupStart: s.warmup?.startDate ?? businessToday(), warmupFirst: String(s.warmup?.firstDay ?? 200), warmupGrowth: String(s.warmup?.growth ?? 2) } : { warmupOn: true, warmupStart: businessToday(), warmupFirst: '200', warmupGrowth: '2', fromName: brand.name, dailyLimit: '200', accent: '#C14B8A', clickTracking: true, requiresLicenseeApproval: brand.id === 'jdco' }}
      intro={<p className="infobox">Send from a subdomain this brand owns (for example news@lawgirl.ca), verified in Amazon SES with DKIM, a custom MAIL FROM domain (SPF) and DMARC. New domains should start around 200 a day and roughly double each week.</p>}
      fields={[
        { k: 'fromName', l: 'From name', req: true }, { k: 'fromEmail', l: 'From address', t: 'email', req: true },
        { k: 'replyTo', l: 'Reply-to address', t: 'email', help: 'Where replies and emailed unsubscribe requests go. Someone must act on those within 2 days.' }, { k: 'dailyLimit', l: 'Daily sending limit', t: 'number', req: true },
        { k: 'postalAddress', l: 'Postal address', t: 'textarea', req: true, help: 'Required by law in every commercial email. A P.O. box is fine.' },
        { k: 'contactLine', l: 'Contact line', req: true, full: true, help: 'A phone number, email or web address people can use to reach you. Required by law; shown in every footer.' },
        { k: 'privacyUrl', l: 'Privacy policy link', t: 'url', help: 'Should mention click tracking.' }, { k: 'configurationSet', l: 'Amazon SES configuration set', help: 'Leave blank to use the server default.' },
        { k: 'logoUrl', l: 'Logo image link', t: 'url', help: 'An https:// link to a PNG or JPG, about 400 px wide.' }, { k: 'accent', l: 'Accent colour', help: 'For example #C14B8A.' },
        { k: 'footerNote', l: 'Footer note', t: 'textarea', help: 'Optional, for example a disclaimer. JD Law: “This email is not legal advice.”' },
        { k: 'clickTracking', l: 'Click tracking', t: 'check', cl: 'Count clicks (set in the SES configuration set)' }, { k: 'openTracking', l: 'Open tracking', t: 'check', cl: 'Count opens (off by default; unreliable and more intrusive)' },
        { k: 'warmupOn', l: 'Warm-up', t: 'check', full: true, cl: 'Warm up this domain: start small and grow each week (recommended for a new domain)' },
        { k: 'warmupStart', l: 'Warm-up starts', t: 'date', when: v => !!v.warmupOn }, { k: 'warmupFirst', l: 'First week: emails a day', t: 'number', when: v => !!v.warmupOn },
        { k: 'warmupGrowth', l: 'Multiply each week by', t: 'select', blank: false, when: v => !!v.warmupOn, o: [['1.5', '1.5×'], ['2', '2× (usual)'], ['3', '3×']], help: 'The daily limit above is the most it will ever reach. Slow down if bounces pass 2% or spam reports 0.1%.' },
        ...(brand.id === 'jdco' ? [] : [{ k: 'requiresLicenseeApproval', l: 'Lawyer approval', t: 'check' as const, cl: 'Every mailing needs a lawyer’s approval' }]),
      ]}
      onSubmit={async v => {
        await api.put(`/api/email/senders/${brand.id}`, {
          fromName: v.fromName, fromEmail: v.fromEmail, replyTo: v.replyTo ?? '', postalAddress: v.postalAddress, contactLine: v.contactLine, dailyLimit: Number(v.dailyLimit),
          privacyUrl: v.privacyUrl ?? '', configurationSet: v.configurationSet ?? '', logoUrl: v.logoUrl ?? '', accent: v.accent || '#C14B8A', footerNote: v.footerNote ?? '',
          clickTracking: !!v.clickTracking, openTracking: !!v.openTracking, warmup: v.warmupOn ? { startDate: v.warmupStart, firstDay: Number(v.warmupFirst) || 200, growth: Number(v.warmupGrowth) || 2 } : null, ...(brand.id === 'jdco' ? {} : { requiresLicenseeApproval: !!v.requiresLicenseeApproval }), rev: s?.rev,
        });
        toast('Sender saved.'); onSaved();
      }} />
  );
}

function BrandSettings({ brand, onClose, onSaved }: { brand: BrandRow; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const members = useLoad(() => api.get<{ members: { id: string; name: string; status?: string }[] }>('/api/members'), []);
  if (!members.data) return null;
  return (
    <FormModal title={`${brand.name}: brand settings`} onClose={onClose} initial={{ status: brand.status, legalName: brand.legalName, frequencyDays: String(brand.frequencyDays), licenseeIds: brand.licenseeIds }}
      fields={[
        { k: 'status', l: 'Status', t: 'select', blank: false, o: ['Setting up', 'Active', 'Paused', 'Retired'], help: 'Only an active brand with a verified domain can send.' },
        { k: 'legalName', l: 'Legal name', help: 'Shown in the footer when it differs from the brand name.' },
        { k: 'frequencyDays', l: 'Frequency cap (days)', t: 'number', help: 'At most one marketing email per person in this many days. 0 turns it off.' },
        { k: 'licenseeIds', l: 'Lawyers who approve mailings', t: 'multi', o: members.data.members.filter(m => m.status !== 'Inactive').map(m => [m.id, m.name] as [string, string]), help: 'Jasmine always can. Used when the sender requires a lawyer’s approval.' },
      ]}
      onSubmit={async v => {
        await api.put(`/api/email/brands/${brand.id}`, { status: v.status, legalName: v.legalName ?? '', frequencyDays: Number(v.frequencyDays) || 0, licenseeIds: v.licenseeIds ?? [], rev: brand.rev });
        toast('Brand saved.'); onSaved();
      }} />
  );
}

type DomainCheck = { domain: string; identityStatus: string; verified: boolean; dkim: string; mailFrom: string; mailFromStatus: string; records: { name: string; value: string }[] };
function DomainCheckModal({ brand, onClose }: { brand: BrandRow; onClose: () => void }) {
  const d = useLoad(() => api.post<DomainCheck>(`/api/email/senders/${brand.id}/check`), [brand.id]);
  return (
    <Modal title={`Domain check: ${brand.name}`} onClose={onClose}>
      <Loaded state={d}>{x => (
        <>
          <p>Domain <strong>{x.domain}</strong>: {x.identityStatus === 'Verified' ? <Status s="Active" /> : <Pill cls="bad">{x.identityStatus}</Pill>}</p>
          <DefList items={[['Verified for sending', x.verified ? 'Yes' : 'No'], ['DKIM', x.dkim], ['MAIL FROM domain', `${x.mailFrom || 'not set'} (${x.mailFromStatus})`]]} />
          {x.identityStatus !== 'Verified' && <p className="warnbox">Until Amazon SES verifies this domain with DKIM and a custom MAIL FROM domain, this brand can draft but not send. Add the domain in SES (Easy DKIM), set a MAIL FROM subdomain, then add these DNS records.</p>}
          {x.records.length > 0 && <div className="tblwrap"><table><thead><tr><th className="num">No.</th><th>CNAME name</th><th>Value</th></tr></thead><tbody>{x.records.map((r, i) => <tr key={r.name}><td className="num"><strong className="rowno">{i + 1}</strong></td><td><code>{r.name}</code></td><td><code>{r.value}</code></td></tr>)}</tbody></table></div>}
          <p className="muted" style={{ fontSize: 12 }}>Also publish DMARC, for example <code>_dmarc.{x.domain}</code> TXT <code>v=DMARC1; p=none; rua=mailto:dmarc@{x.domain}</code>. Gmail and Yahoo require DKIM, SPF and DMARC for bulk mail.</p>
        </>
      )}</Loaded>
    </Modal>
  );
}

/* ---------------- Overview of every brand's list ---------------- */
export function EmailHome() {
  const { me } = useSession();
  const d = useLoad(() => api.get<Overview>('/api/email/overview'), []);
  const [editing, setEditing] = useState<BrandRow | null>(null), [settings, setSettings] = useState<BrandRow | null>(null), [checking, setChecking] = useState<BrandRow | null>(null);
  const admin = isAdmin(me);
  return (
    <>
      <PageHead title="Email lists" sub="Each brand keeps its own list. People join with recorded consent evidence and leave with one click; bounces and spam complaints are blocked everywhere."
        actions={admin ? <a className="btn primary" href={href('email-import')}>Import contacts</a> : undefined} />
      <EmailNav active="email" />
      <Loaded state={d}>{x => (
        <>
          {!x.providerReady && <SetupBanner />}
          {!x.brands.length ? <Empty>You don’t have access to any brand’s email list. Lists need Marketing plus that brand’s division.</Empty> : (
            <div className="grid-cards">{x.brands.map(b => (
              <section className="card" key={b.id} style={{ margin: 0 }}>
                <h3 style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}><a href={href(`email-list/${b.id}`)}>{b.name}</a><Pill cls={BRAND_STATUS[b.status] ?? ''}>{b.status}</Pill></h3>
                <div className="tiles" style={{ margin: '0 0 10px' }}>
                  <div className="tile"><div className="k">Subscribed</div><div className="v small">{n(b.subscribed)}</div></div>
                  <div className="tile"><div className="k">Unsubscribed</div><div className="v small">{n(b.unsubscribed)}</div></div>
                </div>
                <div className="muted" style={{ fontSize: 12.5 }}>
                  {b.sender ? <>From {b.sender.fromName} &lt;{b.sender.fromEmail}&gt; · domain {b.sender.identityStatus || 'not checked'}<br /></> : <>No sender yet<br /></>}
                  Sent today: {n(b.sentToday)} of {n(b.dailyLimit)}{b.dailyLimit < b.maxDailyLimit && ' (warming up)'}
                  {b.needsReview > 0 && <><br /><a href={href(`email-review/${b.id}`)}>{n(b.needsReview)} contacts need evidence review</a></>}
                  {b.expiring > 0 && <><br />{n(b.expiring)} implied consents end within 30 days</>}
                  {b.expired > 0 && <><br />{n(b.expired)} implied consents have ended (not emailed)</>}
                </div>
                <div className="row" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
                  <a className="btn sm" href={href(`email-list/${b.id}`)}>Open list</a>
                  {admin && <button className="btn sm ghost" onClick={() => setEditing(b)}>Sender</button>}
                  {admin && b.sender && <button className="btn sm ghost" onClick={() => setChecking(b)}>Check domain</button>}
                  {admin && <button className="btn sm ghost" onClick={() => setSettings(b)}>Brand settings</button>}
                </div>
              </section>
            ))}</div>
          )}
          <Suppressions count={x.suppressed} brands={x.brands} />
        </>
      )}</Loaded>
      {editing && <SenderForm brand={editing} onClose={() => setEditing(null)} onSaved={d.reload} />}
      {settings && <BrandSettings brand={settings} onClose={() => setSettings(null)} onSaved={d.reload} />}
      {checking && <DomainCheckModal brand={checking} onClose={() => { setChecking(null); d.reload(); }} />}
    </>
  );
}

function Suppressions({ count, brands }: { count: number | null; brands: BrandRow[] }) {
  const { me } = useSession();
  const toast = useToast();
  const [q, setQ] = useState('');
  const list = useLoad(() => api.get<{ suppressions: { email: string; brand: string; brandName: string | null; reason: string; detail: string; createdAt: string }[] }>(`/api/email/suppressions?q=${encodeURIComponent(q)}`), [q]);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<{ email: string; brand: string } | null>(null);
  return (
    <section className="card"><h3>Blocked addresses{count !== null && ` (${n(count)})`} <button className="btn sm" onClick={() => setAdding(true)}>Block an address</button></h3>
      <p className="muted" style={{ marginTop: 0 }}>Hard bounces and spam complaints block an address for every brand. Staff can also block an address for one brand or all of them. You see blocks that concern your brands.</p>
      <div className="toolbar"><input type="search" placeholder="Search blocked addresses" aria-label="Search blocked addresses" value={q} onChange={e => setQ(e.target.value)} /></div>
      <Loaded state={list}>{d => (
        <DataTable rows={d.suppressions} rowKey={s => `${s.email} sort={s => s.email}|${s.brand}`} empty="No blocked addresses."
          columns={[
            { label: 'Email', render: s => s.email }, { label: 'Applies to', render: s => (s.brand ? s.brandName ?? s.brand : 'Every brand') },
            { label: 'Reason', render: s => <Pill cls={s.reason === 'Complaint' ? 'bad' : 'warn'}>{s.reason}</Pill> },
            { label: 'Detail', render: s => s.detail || '—' }, { label: 'Since', render: s => fmtDateTime(s.createdAt) },
            { label: '', render: s => isAdmin(me) && s.reason !== 'Complaint' ? <button className="btn sm ghost" onClick={() => setRemoving(s)}>Unblock</button> : null },
          ]} />
      )}</Loaded>
      {adding && <FormModal title="Block an address" size="narrow" onClose={() => setAdding(false)} initial={{ brand: '' }}
        fields={[{ k: 'email', l: 'Email', t: 'email', req: true }, { k: 'brand', l: 'Block for', t: 'select', blank: 'Every brand', o: brands.map(b => [b.id, b.name] as [string, string]) }, { k: 'detail', l: 'Why', help: 'For example: asked by phone not to be contacted.' }]}
        onSubmit={async v => { await api.post('/api/email/suppressions', { email: v.email, brand: v.brand ?? '', detail: v.detail ?? '' }); toast('Address blocked.'); list.reload(); }} />}
      {removing && <Confirm title="Unblock address" label="Unblock" text={`${removing.email} can be added to lists again. Only do this if you know the address works and the person wants your email.`}
        onClose={() => setRemoving(null)} onConfirm={async () => { await api.post('/api/email/suppressions/remove', removing); toast('Unblocked.'); list.reload(); }} />}
    </section>
  );
}

/* ---------------- One brand's list ---------------- */
type Sub = { number?: number | null;
  id: string; email: string; firstName: string; lastName: string; company: string; phone: string; jobTitle: string; organizationType: string; industry: string; city: string; province: string; country: string; website: string;
  emailStatus: string; emailCheckNote: string; status: string; consentType: string; consentBasis: string; consentReview: string; consentDate: string; consentSource: string; impliedUntil: string;
  unsubscribedAt: string | null; unsubscribeSource: string; suppressed: string | null; tags: string[]; rev: number;
};
type Directory = { number?: number | null; id: string; name: string; description: string; sourceSummary: string; members: number; needsReview: number; archivedAt: string | null; createdByName: string; rev: number };
const personFields = [
  { k: 'firstName', l: 'First name' }, { k: 'lastName', l: 'Last name' }, { k: 'company', l: 'Organization' }, { k: 'jobTitle', l: 'Job title' },
  { k: 'organizationType', l: 'Organization type', help: 'For example: insurer, broker, adjuster, municipality.' }, { k: 'industry', l: 'Industry' },
  { k: 'city', l: 'City' }, { k: 'province', l: 'Province or state', help: 'Short code: ON, AB, NY…' },
] as const;
const personBody = (v: Record<string, any>) => Object.fromEntries(['firstName', 'lastName', 'company', 'phone', 'jobTitle', 'organizationType', 'industry', 'city', 'province', 'website'].map(k => [k, v[k] ?? ''])) as Record<string, string>;
const REVIEW_PILL: Record<string, string> = { 'Needs review': 'warn', Approved: 'ok', Rejected: 'bad' };
const ADDR_PILL: Record<string, string> = { Invalid: 'bad', Risky: 'warn', Valid: 'ok' };

export function EmailList({ brand }: { brand: string }) {
  const { me } = useSession();
  const toast = useToast();
  const brands = useBrands();
  const [f, setF] = useState({ q: '', status: '', basis: '', review: '', directory: '', tag: '' }), [page, setPage] = useState(0);
  const qs = new URLSearchParams({ ...f, page: String(page) }).toString();
  const list = useLoad(() => api.get<{ subscribers: Sub[]; total: number; page: number; pageSize: number }>(`/api/email/lists/${brand}/subscribers?${qs}`), [brand, qs]);
  const dirs = useLoad(() => api.get<{ directories: Directory[] }>(`/api/email/directories?brand=${brand}`), [brand]);
  const tags = useLoad(() => api.get<{ tags: { id: string; name: string; members: number }[] }>(`/api/email/tags?brand=${brand}`), [brand]);
  const [adding, setAdding] = useState(false), [resub, setResub] = useState(false), [unsub, setUnsub] = useState<Sub | null>(null), [open, setOpen] = useState<Sub | null>(null);
  const [fromContacts, setFromContacts] = useState(false), [newDir, setNewDir] = useState(false);
  const name = nameOf(brands.data?.brands, brand), today = businessToday();
  const setFilter = (k: keyof typeof f, v: string) => { setF(x => ({ ...x, [k]: v })); setPage(0); };
  const reloadAll = () => { list.reload(); dirs.reload(); tags.reload(); };
  return (
    <>
      <PageHead title={`${name} list`} crumb={<a href={href('email')}>Email lists</a>}
        actions={<>{isAdmin(me) && <a className="btn" href={href(`email-import/${brand}`)}>Import contacts</a>}<button className="btn" onClick={() => setFromContacts(true)}>Add marketing contacts</button><button className="btn primary" onClick={() => { setResub(false); setAdding(true); }}>Add person</button></>} />
      <div className="toolbar" style={{ flexWrap: 'wrap' }}>
        <input type="search" placeholder="Search email, name, organization or title" aria-label="Search" value={f.q} onChange={e => setFilter('q', e.target.value)} />
        <select aria-label="Status" value={f.status} onChange={e => setFilter('status', e.target.value)}>
          <option value="">Everyone</option><option>Subscribed</option><option>Unsubscribed</option><option value="Expired">Implied consent ended</option><option value="Suppressed">Blocked</option>
        </select>
        <select aria-label="Consent basis" value={f.basis} onChange={e => setFilter('basis', e.target.value)}><option value="">Any basis</option>{CONSENT_BASES.map(b => <option key={b.id} value={b.id}>{b.short}</option>)}</select>
        <select aria-label="Evidence review" value={f.review} onChange={e => setFilter('review', e.target.value)}><option value="">Any review</option><option>Needs review</option><option>Approved</option><option>Rejected</option></select>
        <select aria-label="Directory" value={f.directory} onChange={e => setFilter('directory', e.target.value)}><option value="">Any directory</option>{(dirs.data?.directories ?? []).map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select>
        <select aria-label="Tag" value={f.tag} onChange={e => setFilter('tag', e.target.value)}><option value="">Any tag</option>{(tags.data?.tags ?? []).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
      </div>
      <Loaded state={list}>{d => (
        <>
          <p className="muted" style={{ margin: '0 0 8px' }}>{n(d.total)} {d.total === 1 ? 'person' : 'people'}{d.total > d.pageSize && ` · showing ${n(d.page * d.pageSize + 1)}–${n(Math.min(d.total, (d.page + 1) * d.pageSize))}`}</p>
          <DataTable rows={d.subscribers} rowKey={s => s.id} sort={s => s.email} empty={Object.values(f).some(Boolean) ? 'Nobody matches.' : 'Nobody on this list yet. Import contacts or add people one at a time.'}
            columns={[
              { label: 'Email', render: s => <><button className="linkbtn" onClick={() => setOpen(s)}><strong>{s.email}</strong></button><div className="muted">{[s.firstName, s.lastName].filter(Boolean).join(' ')}{s.jobTitle && ` · ${s.jobTitle}`}{s.company && ` · ${s.company}`}</div>{s.tags.length > 0 && <div>{s.tags.map(t => <Pill key={t}>{t}</Pill>)}</div>}</> },
              { label: 'Status', render: s => s.suppressed ? <Pill cls="bad">Blocked: {s.suppressed}</Pill> : s.status === 'Unsubscribed' ? <><Status s="Unsubscribed" /><div className="muted">{fmtDate(s.unsubscribedAt)} · {s.unsubscribeSource}</div></>
                : s.consentType === 'Implied' && s.impliedUntil < today ? <Pill cls="warn">Consent ended</Pill> : <Status s="Subscribed" /> },
              { label: 'Consent', render: s => <>{basisLabel(s.consentBasis)}{s.consentReview !== 'Not needed' && <> <Pill cls={REVIEW_PILL[s.consentReview] ?? ''}>{s.consentReview}</Pill></>}{s.consentType === 'Implied' && <span className="muted"> until {fmtDate(s.impliedUntil)}</span>}<div className="muted">{fmtDate(s.consentDate)} · {s.consentSource}</div></> },
              { label: 'Address', render: s => s.emailStatus === 'Unchecked' ? <span className="muted">—</span> : <span title={s.emailCheckNote}><Pill cls={ADDR_PILL[s.emailStatus] ?? ''}>{s.emailStatus}</Pill></span> },
              { label: '', render: s => <div className="acts-cell"><button className="btn sm ghost" onClick={() => setOpen(s)}>Details</button>{s.status === 'Subscribed' && <button className="btn sm ghost" onClick={() => setUnsub(s)}>Unsubscribe</button>}</div> },
            ]} />
          {d.total > d.pageSize && <div className="toolbar" style={{ justifyContent: 'flex-end' }}>
            <button className="btn sm" disabled={page === 0} onClick={() => setPage(p => p - 1)}>Previous</button>
            <button className="btn sm" disabled={(page + 1) * d.pageSize >= d.total} onClick={() => setPage(p => p + 1)}>Next</button>
          </div>}
        </>
      )}</Loaded>
      <Loaded state={dirs}>{x => (
        <section className="card"><h3>Directories <button className="btn sm" onClick={() => setNewDir(true)}>New directory</button></h3>
          <p className="muted" style={{ marginTop: 0 }}>Where contacts came from, for example “Ontario adjusters 2026”. A directory is never consent: each contact still needs a consent basis with evidence.</p>
          <DataTable rows={x.directories} rowKey={r => r.id} sort={r => r.name} empty="No directories yet."
            columns={[
              { label: 'Directory', render: r => <><button className="linkbtn" onClick={() => setFilter('directory', r.id)}><strong>{r.name}</strong></button>{r.archivedAt && <> <Pill>Archived</Pill></>}<div className="muted">{r.sourceSummary || r.description}</div></> },
              { label: 'Contacts', num: true, render: r => n(r.members) },
              { label: 'Needs review', num: true, render: r => r.needsReview ? <a href={href(`email-review/${brand}/${r.id}`)}>{n(r.needsReview)}</a> : '0' },
              { label: 'Created by', render: r => r.createdByName || '—' },
            ]} />
        </section>
      )}</Loaded>
      <CustomFieldsCard brand={brand} />
      {newDir && <FormModal title="New directory" size="narrow" onClose={() => setNewDir(false)}
        fields={[{ k: 'name', l: 'Name', req: true }, { k: 'sourceSummary', l: 'Where the contacts come from', t: 'textarea', rows: 2 }, { k: 'description', l: 'Notes', t: 'textarea', rows: 2 }]}
        onSubmit={async v => { await api.post('/api/email/directories', { brand, name: v.name, sourceSummary: v.sourceSummary ?? '', description: v.description ?? '' }); toast('Directory created.'); dirs.reload(); }} />}
      {adding && <FormModal title={resub ? 'Resubscribe with new consent' : `Add to ${name}`} onClose={() => setAdding(false)} initial={{ basis: 'express_written', consentDate: today, directoryId: f.directory }}
        note="Only add people who agreed to hear from this brand, who bought from or asked it something recently, or whose published or disclosed business address you can evidence. Never add bought or rented lists."
        fields={[{ k: 'email', l: 'Email', t: 'email', req: true }, ...personFields, ...consentFields,
          { k: 'directoryId', l: 'Directory', t: 'select', blank: 'None', o: (dirs.data?.directories ?? []).filter(x => !x.archivedAt).map(x => [x.id, x.name] as [string, string]) },
          { k: 'tags', l: 'Tags', help: 'Separate with commas.' },
          ...(resub ? [{ k: 'resubscribe', l: 'Resubscribe', t: 'check' as const, req: true, cl: 'They unsubscribed before and have now given express consent again', full: true }] : [])]}
        onSubmit={async v => {
          try {
            const r = await api.post<{ review: boolean }>(`/api/email/lists/${brand}/subscribers`, { email: v.email, ...personBody(v), ...consentBody(v), directoryId: v.directoryId || undefined, tags: String(v.tags ?? '').split(',').map(t => t.trim()).filter(Boolean), resubscribe: !!v.resubscribe });
            toast(r.review ? 'Added. A reviewer must approve the evidence before they’re emailed.' : 'Added.');
          } catch (e) {
            if (e instanceof ApiError && /unsubscribed/.test(e.message) && !resub) { setResub(true); throw new Error(`${e.message} Tick the box below to confirm.`); }
            throw e;
          }
          reloadAll();
        }} />}
      {open && <SubscriberDetail brand={brand} sub={open} onClose={() => setOpen(null)} onChanged={reloadAll} />}
      {unsub && <Confirm title="Unsubscribe" label="Unsubscribe" text={`${unsub.email} will stop receiving ${name} emails. Other brands’ lists aren’t affected. Use this when someone asks by phone, email or in person.`}
        onClose={() => setUnsub(null)} onConfirm={async () => { await api.post(`/api/email/lists/${brand}/subscribers/${unsub.id}/unsubscribe`); toast('Unsubscribed.'); list.reload(); }} />}
      {fromContacts && <FormModal title="Add marketing contacts" size="narrow" submitLabel="Add them" onClose={() => setFromContacts(false)} initial={{ basis: 'express_written' }}
        intro={<p style={{ marginTop: 0 }}>Adds marketing contacts tagged {name} whose email permission is Granted, using the date and evidence recorded on each contact. Nobody who unsubscribed or is blocked is added, and people already on the list are left as they are.</p>}
        fields={[{ k: 'basis', l: 'What their permission is', t: 'select', req: true, blank: false, full: true, o: CONSENT_BASES.filter(b => !b.review).map(b => [b.id, b.label] as [string, string]) },
          { k: 'consentDate', l: 'Date to use when a contact has none', t: 'date' }]}
        onSubmit={async v => { const r = await api.post<{ added: number; eligible: number; expired: number }>(`/api/email/lists/${brand}/from-contacts`, { basis: v.basis, consentDate: v.consentDate || undefined }); toast(`${r.added} added (${r.eligible} eligible${r.expired ? `, ${r.expired} with consent ended` : ''}).`); reloadAll(); }} />}
    </>
  );
}

type SubDetail = {
  subscriber: Sub & { reviewedAt: string | null; reviewedByName: string | null };
  evidence: { id: string; basis: string; obtainedAt: string; obtainedByName: string | null; method: string; sourceUrl: string; requestWording: string; relevanceNote: string; noSolicitationChecked: number; expiresAt: string | null; notes: string; ip: string; createdAt: string }[];
  log: { id: string; change: string; fromValue: string; toValue: string; source: string; actorName: string | null; at: string }[];
  tags: string[]; directories: { id: string; name: string }[];
  mailings: { id: string; name: string; status: string; skipReason: string; sentAt: string | null; deliveredAt: string | null; firstClickAt: string | null; bounced: number; complained: number }[];
};
function SubscriberDetail({ brand, sub, onClose, onChanged }: { brand: string; sub: Sub; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const d = useLoad(() => api.get<SubDetail>(`/api/email/subscribers/${sub.id}?brand=${brand}`), [sub.id, brand]);
  const [mode, setMode] = useState<'' | 'edit' | 'tags' | 'basis'>('');
  const done = () => { d.reload(); onChanged(); };
  return (
    <Modal title={sub.email} onClose={onClose}>
      <Loaded state={d}>{x => {
        const s = x.subscriber;
        return (
          <>
            <div className="toolbar" style={{ gap: 6 }}>
              <button className="btn sm" onClick={() => setMode('edit')}>Edit details</button>
              <button className="btn sm" onClick={() => setMode('tags')}>Tags</button>
              {s.status === 'Subscribed' && <button className="btn sm" onClick={() => setMode('basis')}>Record new consent</button>}
            </div>
            <DefList items={[
              ['Name', [s.firstName, s.lastName].filter(Boolean).join(' ') || '—'], ['Organization', [s.company, s.organizationType, s.industry].filter(Boolean).join(' · ') || '—'],
              ['Job title', s.jobTitle || '—'], ['Location', [s.city, s.province, s.country].filter(Boolean).join(', ') || '—'],
              ['Status', s.status], ['Consent', `${basisLabel(s.consentBasis)} since ${fmtDate(s.consentDate)}${s.consentType === 'Implied' ? `, until ${fmtDate(s.impliedUntil)}` : ''}`],
              ['Evidence review', `${s.consentReview}${s.reviewedByName ? ` by ${s.reviewedByName}, ${fmtDateTime(s.reviewedAt)}` : ''}`],
              ['Address check', `${s.emailStatus}${s.emailCheckNote ? `: ${s.emailCheckNote}` : ''}`],
              ['Tags', x.tags.join(', ') || '—'], ['Directories', x.directories.map(r => r.name).join(', ') || '—'],
            ]} />
            <CustomValues brand={brand} subscriberId={s.id} />
            <h4>Consent evidence</h4>
            <DataTable rows={x.evidence} rowKey={e => e.id} empty="No evidence recorded."
              columns={[
                { label: 'Recorded', render: e => <>{fmtDateTime(e.createdAt)}<div className="muted">{e.obtainedByName ?? e.method}</div></> },
                { label: 'Basis', render: e => <>{basisLabel(e.basis)}<div className="muted">given {fmtDate(e.obtainedAt)}{e.expiresAt && `, ends ${fmtDate(e.expiresAt)}`}</div></> },
                { label: 'Evidence', render: e => <>{e.notes}{e.sourceUrl && <div><a href={e.sourceUrl} target="_blank" rel="noreferrer noopener">{e.sourceUrl}</a></div>}{e.relevanceNote && <div className="muted">Relevance: {e.relevanceNote}</div>}{e.requestWording && <div className="muted">Wording: “{e.requestWording}”</div>}{e.noSolicitationChecked ? <div className="muted">No-solicitation statement checked</div> : null}</> },
              ]} />
            <h4>History</h4>
            <DataTable rows={x.log} rowKey={l => l.id} empty="No changes recorded."
              columns={[{ label: 'When', render: l => fmtDateTime(l.at) }, { label: 'Change', render: l => `${l.change.replace(/_/g, ' ')}${l.toValue ? `: ${l.toValue.startsWith('implied') || l.toValue.startsWith('express') ? basisLabel(l.toValue) : l.toValue}` : ''}` }, { label: 'By', render: l => l.actorName ?? l.source.replace(/_/g, ' ') }]} />
            <h4>Mailings</h4>
            <DataTable rows={x.mailings} rowKey={m => m.id} empty="No mailings yet."
              columns={[{ label: 'Mailing', render: m => <a href={href(`mailing/${m.id}`)}>{m.name}</a> }, { label: 'Result', render: m => m.bounced ? <Pill cls="bad">Bounced</Pill> : m.complained ? <Pill cls="bad">Spam report</Pill> : m.status === 'Skipped' ? <>Skipped<div className="muted">{m.skipReason}</div></> : m.status },
                { label: 'Sent', render: m => fmtDateTime(m.sentAt) }, { label: 'Clicked', render: m => (m.firstClickAt ? fmtDateTime(m.firstClickAt) : '—') }]} />
            <div className="note form-note"><DeleteRecord type="subscriber" id={s.id} onDone={() => { onClose(); onChanged(); }} /></div>
            {mode === 'edit' && <FormModal title="Edit details" onClose={() => setMode('')} initial={s}
              intro={<p style={{ marginTop: 0 }}>To change an address, add the new one and unsubscribe the old one. Details are shared by every brand’s list.</p>}
              fields={[...personFields, { k: 'phone', l: 'Phone', t: 'tel' }, { k: 'website', l: 'Website', t: 'url' }]}
              onSubmit={async v => { await api.patch(`/api/email/subscribers/${s.id}`, { ...personBody(v), country: s.country || 'CA', rev: s.rev }); toast('Saved.'); done(); }} />}
            {mode === 'tags' && <FormModal title="Tags" size="narrow" onClose={() => setMode('')} initial={{ tags: x.tags.join(', ') }} fields={[{ k: 'tags', l: 'Tags', help: 'Separate with commas. Tags belong to this brand.' }]}
              onSubmit={async v => { await api.put(`/api/email/subscribers/${s.id}/tags`, { brand, tags: String(v.tags ?? '').split(',').map(t => t.trim()).filter(Boolean) }); toast('Tags saved.'); done(); }} />}
            {mode === 'basis' && <FormModal title="Record new consent" onClose={() => setMode('')} initial={{ basis: 'express_written', consentDate: businessToday() }}
              intro={<p style={{ marginTop: 0 }}>For example when someone with implied consent agrees to keep hearing from you. The earlier evidence is kept.</p>}
              fields={consentFields} onSubmit={async v => { await api.post(`/api/email/subscribers/${s.id}/subscriptions/${brand}`, consentBody(v)); toast('Consent recorded.'); done(); }} />}
          </>
        );
      }}</Loaded>
    </Modal>
  );
}

/* ---------------- Review queue ---------------- */
type ReviewItem = { id: string; email: string; firstName: string; lastName: string; company: string; jobTitle: string; organizationType: string; industry: string; province: string; emailStatus: string; consentBasis: string; consentDate: string; sourceUrl: string; relevanceNote: string; noSolicitationChecked: number; notes: string; obtainedByName: string | null };
export function EmailReview({ brand: initial, directory }: { brand?: string; directory?: string }) {
  const toast = useToast();
  const brands = useBrands();
  const [brand, setBrand] = useState(initial ?? '');
  const b = brand || brands.data?.brands[0]?.id || '';
  const q = useLoad(() => (b ? api.get<{ items: ReviewItem[]; canReview: boolean }>(`/api/email/review?brand=${b}${directory ? `&directory=${directory}` : ''}`) : Promise.resolve({ items: [], canReview: false })), [b, directory]);
  const [picked, setPicked] = useState<Set<string>>(new Set()), [acting, setActing] = useState<'' | 'approve' | 'reject'>('');
  return (
    <>
      <PageHead title="Consent review" crumb={<a href={href('email')}>Email lists</a>} sub="Published and disclosed business addresses are only emailed after a reviewer checks the evidence: the source page, that it has no “no unsolicited email” statement, and that your emails are relevant to the person’s role." />
      <EmailNav active="email-review" />
      <Loaded state={brands}>{bs => <div className="toolbar"><BrandSelect brands={bs.brands} value={b} onChange={v => { setBrand(v); setPicked(new Set()); }} />{directory && <span className="muted">One directory only · <a href={href(`email-review/${b}`)}>show all</a></span>}</div>}</Loaded>
      <Loaded state={q}>{x => (
        <>
          {!x.canReview && <p className="infobox">You can see this queue, but only reviewers and marketing managers can approve or reject evidence.</p>}
          {x.canReview && x.items.length > 0 && <div className="toolbar" style={{ gap: 6 }}>
            <button className="btn sm" onClick={() => setPicked(picked.size === x.items.length ? new Set() : new Set(x.items.map(i => i.id)))}>{picked.size === x.items.length ? 'Clear selection' : 'Select all'}</button>
            <button className="btn sm primary" disabled={!picked.size} onClick={() => setActing('approve')}>Approve {picked.size || ''}</button>
            <button className="btn sm danger" disabled={!picked.size} onClick={() => setActing('reject')}>Reject {picked.size || ''}</button>
          </div>}
          <DataTable rows={x.items} rowKey={i => i.id} empty="Nothing waiting for review."
            columns={[
              ...(x.canReview ? [{ label: '', render: (i: ReviewItem) => <input type="checkbox" aria-label={`Select ${i.email}`} checked={picked.has(i.id)} onChange={e => { const s = new Set(picked); if (e.target.checked) s.add(i.id); else s.delete(i.id); setPicked(s); }} /> }] : []),
              { label: 'Contact', render: i => <><strong>{i.email}</strong><div className="muted">{[[i.firstName, i.lastName].filter(Boolean).join(' '), i.jobTitle, i.company].filter(Boolean).join(' · ')}</div><div className="muted">{[i.organizationType, i.industry, i.province].filter(Boolean).join(' · ')}</div></> },
              { label: 'Basis', render: i => <>{basisLabel(i.consentBasis)}<div className="muted">{fmtDate(i.consentDate)}{i.obtainedByName && ` · ${i.obtainedByName}`}</div></> },
              { label: 'Evidence', render: i => <>{i.sourceUrl ? <a href={i.sourceUrl} target="_blank" rel="noreferrer noopener">{i.sourceUrl}</a> : <span className="muted">No source link</span>}<div className="muted">{i.notes}</div>{i.relevanceNote && <div>Relevance: {i.relevanceNote}</div>}{i.consentBasis === 'implied_published' && <div className="muted">{i.noSolicitationChecked ? 'No-solicitation statement checked' : 'Not checked for a no-solicitation statement'}</div>}</> },
              { label: 'Address', render: i => i.emailStatus === 'Unchecked' ? '—' : <Pill cls={ADDR_PILL[i.emailStatus] ?? ''}>{i.emailStatus}</Pill> },
            ]} />
        </>
      )}</Loaded>
      {acting && <FormModal title={acting === 'approve' ? `Approve ${picked.size} contacts` : `Reject ${picked.size} contacts`} size="narrow" submitLabel={acting === 'approve' ? 'Approve' : 'Reject'} onClose={() => setActing('')}
        intro={<p style={{ marginTop: 0 }}>{acting === 'approve' ? 'Approve only if the source page shows the address, has no statement refusing unsolicited email, and your emails relate to each person’s business role.' : 'Rejected contacts stay on the list but are never emailed on this evidence.'}</p>}
        fields={[{ k: 'note', l: 'Note (optional)' }]}
        onSubmit={async v => { const r = await api.post<{ changed: number }>('/api/email/review', { brand: b, action: acting, ids: [...picked], note: v.note ?? '' }); toast(`${r.changed} ${acting === 'approve' ? 'approved' : 'rejected'}.`); setPicked(new Set()); q.reload(); }} />}
    </>
  );
}

/* ---------------- Bulk import ---------------- */
type Problem = { row: number; email: string; message: string };
type Mapped = Record<(typeof IMPORT_COLUMNS)[number], string>;
type DryRun = { newContacts: number; addedToList: number; alreadyOnList: number; skipped: number; risky: number; needsReview: number; reasons: Record<string, number> };
const COLUMN_LABELS: Record<(typeof IMPORT_COLUMNS)[number], string> = {
  email: 'Email (required)', firstName: 'First name', lastName: 'Last name', company: 'Organization', phone: 'Phone', jobTitle: 'Job title', organizationType: 'Organization type', industry: 'Industry',
  city: 'City', province: 'Province or state', country: 'Country', website: 'Website', sourceUrl: 'Source link (per person)', consentDate: 'Consent date (per person)', consentSource: 'Consent evidence (per person)',
};
const MAX_BYTES = 40 * 1024 * 1024;

export function EmailImport({ brand: initialBrand }: { brand?: string }) {
  const { me } = useSession();
  const toast = useToast();
  const bl = useBrands();
  const brands = bl.data?.brands ?? [];
  const [brandSel, setBrand] = useState(initialBrand ?? '');
  const brand = brands.some(b => b.id === brandSel) ? brandSel : brands[0]?.id ?? '';
  const dirs = useLoad(() => (brand ? api.get<{ directories: Directory[] }>(`/api/email/directories?brand=${brand}`) : Promise.resolve({ directories: [] })), [brand]);
  const [file, setFile] = useState(''), [rows, setRows] = useState<string[][]>([]);
  const [map, setMap] = useState<Record<string, number>>({}), [cmap, setCmap] = useState<Record<string, number>>({});
  const cfields = useLoad(() => (brand ? api.get<{ fields: { key: string; label: string }[] }>(`/api/email/fields/${brand}`) : Promise.resolve({ fields: [] })), [brand]);
  const [basis, setBasis] = useState('express_written'), [consentDate, setConsentDate] = useState(businessToday()), [source, setSource] = useState(''), [attest, setAttest] = useState(false);
  const [directoryId, setDirectoryId] = useState(''), [newDirectory, setNewDirectory] = useState(''), [tag, setTag] = useState('');
  const [sourceUrl, setSourceUrl] = useState(''), [relevanceNote, setRelevanceNote] = useState(''), [noSolicitation, setNoSolicitation] = useState(false);
  const [dry, setDry] = useState<DryRun | null>(null), [dryBusy, setDryBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; added: number; existing: number; skipped: number } | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]), [finished, setFinished] = useState(false), [err, setErr] = useState('');
  if (!isAdmin(me)) return <><PageHead title="Import contacts" /><section className="card"><p style={{ margin: 0 }}>Imports are for administrators.</p></section></>;
  const header = rows[0] ?? [], body = rows.slice(1);
  const review = REVIEW_BASES.includes(basis);
  const reset = () => { setDry(null); setErr(''); };
  const load = async (f: File) => {
    if (f.size > MAX_BYTES) return toast('This file is over 40 MB. Split it into smaller files.');
    const parsed = parseCsv(await f.text());
    if (parsed.length < 2) return toast('That file has no rows under the header.');
    const guess: Record<string, number> = {};
    parsed[0].forEach((h, i) => { const k = IMPORT_ALIASES[h.trim().toLowerCase()]; if (k && guess[k] === undefined) guess[k] = i; });
    const cguess: Record<string, number> = {};
    for (const cf of cfields.data?.fields ?? []) { const i = parsed[0].findIndex(h => [cf.key, cf.label.toLowerCase()].includes(h.trim().toLowerCase())); if (i >= 0) cguess[cf.key] = i; }
    setFile(f.name); setRows(parsed); setMap(guess); setCmap(cguess); setProgress(null); setProblems([]); setFinished(false); reset();
  };
  const pick = (r: string[]): Mapped => Object.fromEntries(IMPORT_COLUMNS.map(k => [k, map[k] === undefined ? '' : (r[map[k]] ?? '').trim()])) as Mapped;
  const pickAll = (r: string[]) => ({ ...pick(r), custom: Object.fromEntries(Object.entries(cmap).map(([k, i]) => [k, (r[i] ?? '').trim().slice(0, 500)])) });
  const head = () => ({ brand, basis, consentDate, consentSource: source.trim(), directoryId, tag: tag.trim(), sourceUrl: sourceUrl.trim(), relevanceNote: relevanceNote.trim(), noSolicitationChecked: noSolicitation });
  const validate = () => {
    if (map.email === undefined) return 'Choose which column holds the email address.';
    if (source.trim().length < 5) return 'Describe where these people gave consent.';
    if (review && relevanceNote.trim().length < 5) return 'Say how your emails relate to these people’s business roles.';
    if (basis === 'implied_published' && !noSolicitation) return 'Confirm the pages don’t say the people don’t want unsolicited email.';
    return '';
  };
  const dryRun = async () => {
    const problem = validate();
    if (problem) return setErr(problem);
    setErr(''); setDryBusy(true);
    try {
      const sum: DryRun = { newContacts: 0, addedToList: 0, alreadyOnList: 0, skipped: 0, risky: 0, needsReview: 0, reasons: {} };
      for (let i = 0; i * IMPORT_CHUNK < body.length; i++) {
        const r = await api.post<DryRun>('/api/email/imports/dry-run', { ...head(), index: i, rows: body.slice(i * IMPORT_CHUNK, (i + 1) * IMPORT_CHUNK).map(pickAll) });
        for (const k of ['newContacts', 'addedToList', 'alreadyOnList', 'skipped', 'risky', 'needsReview'] as const) sum[k] += r[k];
        for (const [k, v] of Object.entries(r.reasons)) sum.reasons[k] = (sum.reasons[k] ?? 0) + v;
      }
      setDry(sum);
    } catch (e) { setErr((e as Error).message); } finally { setDryBusy(false); }
  };
  const start = async () => {
    const problem = validate();
    if (problem) return setErr(problem);
    if (!attest) return setErr('Confirm the consent statement.');
    setErr('');
    try {
      let dir = directoryId;
      if (!dir && newDirectory.trim()) dir = (await api.post<{ id: string }>('/api/email/directories', { brand, name: newDirectory.trim(), sourceSummary: source.trim() })).id;
      const imp = await api.post<{ id: string }>('/api/email/imports', { ...head(), directoryId: dir, filename: file, totalRows: body.length, attest: true });
      const total = Math.ceil(body.length / IMPORT_CHUNK);
      const sum = { done: 0, total, added: 0, existing: 0, skipped: 0 };
      const found: Problem[] = [];
      setProgress({ ...sum });
      for (let i = 0; i < total; i++) {
        const chunk = body.slice(i * IMPORT_CHUNK, (i + 1) * IMPORT_CHUNK).map(pickAll);
        let res: { added: number; existing: number; skipped: number; errors: Problem[] } | null = null;
        // Each chunk can be safely retried: the server ignores a chunk it has already applied.
        for (let attempt = 0; attempt < 4 && !res; attempt++) {
          try { res = await api.post(`/api/email/imports/${imp.id}/chunks`, { index: i, rows: chunk }); }
          catch (e) { if (attempt === 3 || (e instanceof ApiError && e.status < 500)) throw e; await new Promise(r => setTimeout(r, 1500 * (attempt + 1))); }
        }
        sum.done++; sum.added += res!.added; sum.existing += res!.existing; sum.skipped += res!.skipped;
        if (found.length < 1000) found.push(...res!.errors);
        setProgress({ ...sum }); setProblems([...found]);
      }
      await api.post(`/api/email/imports/${imp.id}/complete`);
      setFinished(true); toast('Import finished.');
    } catch (e) { setErr((e as Error).message); }
  };
  const busy = !!progress && !finished && !err;
  const bName = nameOf(brands, brand);
  return (
    <>
      <PageHead title="Import contacts" crumb={<a href={href('email')}>Email lists</a>} sub="Bring in contacts from Sender, HubSpot or a spreadsheet. Check the file with a dry run first; nothing is written until you import." />
      <section className="card"><h3>1. Choose the brand, directory and file</h3>
        <div className="toolbar" style={{ flexWrap: 'wrap' }}>
          {brands.length > 0 && <BrandSelect brands={brands} value={brand} disabled={busy} onChange={v => { setBrand(v); setDirectoryId(''); reset(); }} />}
          <select aria-label="Directory" value={directoryId} disabled={busy} onChange={e => { setDirectoryId(e.target.value); reset(); }}>
            <option value="">No directory / new directory</option>{(dirs.data?.directories ?? []).filter(d => !d.archivedAt).map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
          {!directoryId && <input aria-label="New directory name" placeholder="New directory name (optional)" value={newDirectory} disabled={busy} onChange={e => setNewDirectory(e.target.value)} />}
          <input aria-label="Tag for everyone in the file" placeholder="Tag everyone (optional)" value={tag} disabled={busy} onChange={e => setTag(e.target.value)} />
          <label className="btn" style={{ cursor: 'pointer' }}>Choose CSV file<input type="file" accept=".csv,text/csv" className="sr" disabled={busy} onChange={async e => { const f = e.target.files?.[0]; if (f) await load(f); e.target.value = ''; }} /></label>
          {file && <span className="muted">{file} · {n(body.length)} rows</span>}
        </div>
        <p className="muted" style={{ fontSize: 12.5, margin: 0 }}>In Sender: Subscribers › Export. In HubSpot: Contacts › Export, CSV. Export only people who are subscribed; leave out unsubscribed, bounced and spam-complaint contacts.</p>
      </section>
      {rows.length > 1 && (
        <section className="card"><h3>2. Match the columns</h3>
          <div className="fgrid">{IMPORT_COLUMNS.map(k => (
            <div className="field" key={k}><label htmlFor={`map-${k}`}>{COLUMN_LABELS[k]}</label>
              <select id={`map-${k}`} value={map[k] ?? ''} disabled={busy} onChange={e => { reset(); setMap(m => { const x = { ...m }; if (e.target.value === '') delete x[k]; else x[k] = Number(e.target.value); return x; }); }}>
                <option value="">Not in this file</option>{header.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}
              </select></div>
          ))}
          {(cfields.data?.fields ?? []).map(cf => (
            <div className="field" key={`c-${cf.key}`}><label htmlFor={`cmap-${cf.key}`}>{cf.label} (custom)</label>
              <select id={`cmap-${cf.key}`} value={cmap[cf.key] ?? ''} disabled={busy} onChange={e => { reset(); setCmap(m => { const x = { ...m }; if (e.target.value === '') delete x[cf.key]; else x[cf.key] = Number(e.target.value); return x; }); }}>
                <option value="">Not in this file</option>{header.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}
              </select></div>
          ))}</div>
          <div className="tblwrap" style={{ marginTop: 10 }}><table><thead><tr><th className="num">No.</th>{IMPORT_COLUMNS.filter(k => map[k] !== undefined).map(k => <th key={k}>{COLUMN_LABELS[k].replace(/ \(.*\)/, '')}</th>)}</tr></thead>
            <tbody>{body.slice(0, 5).map((r, i) => { const p = pick(r); return <tr key={i}><td className="num"><strong className="rowno">{i + 1}</strong></td>{IMPORT_COLUMNS.filter(k => map[k] !== undefined).map(k => <td key={k}>{p[k]}</td>)}</tr>; })}</tbody></table></div>
          <p className="muted" style={{ fontSize: 12 }}>First 5 rows shown.</p>
        </section>
      )}
      {rows.length > 1 && (
        <section className="card"><h3>3. Record the consent</h3>
          <div className="fgrid">
            <div className="field full"><label htmlFor="basis">How these people agreed to hear from {bName}</label>
              <select id="basis" value={basis} disabled={busy} onChange={e => { setBasis(e.target.value); reset(); }}>{CONSENT_BASES.map(b => <option key={b.id} value={b.id}>{b.label}</option>)}</select>
              <small>Implied consent stops allowing email after its period. Published and disclosed addresses land in the review queue and aren’t emailed until a reviewer approves them.</small></div>
            <div className="field"><label htmlFor="cdate">Consent date</label><input id="cdate" type="date" value={consentDate} max={businessToday()} disabled={busy} onChange={e => { setConsentDate(e.target.value); reset(); }} />
              <small>Used for rows without their own consent date.</small></div>
            <div className="field"><label htmlFor="csrc">Where they gave consent</label><input id="csrc" value={source} disabled={busy} placeholder="e.g. Sender list: Law Girl newsletter sign-ups" onChange={e => setSource(e.target.value)} /></div>
            {basis === 'implied_published' && <div className="field full"><label htmlFor="surl">Source page (for rows without their own source link)</label><input id="surl" value={sourceUrl} disabled={busy} placeholder="https://…" onChange={e => { setSourceUrl(e.target.value); reset(); }} /></div>}
            {review && <div className="field full"><label htmlFor="rel">How your emails relate to these people’s business roles</label><input id="rel" value={relevanceNote} disabled={busy} onChange={e => setRelevanceNote(e.target.value)} /></div>}
            {basis === 'implied_published' && <div className="field full"><label className="chk"><input type="checkbox" checked={noSolicitation} disabled={busy} onChange={e => setNoSolicitation(e.target.checked)} /> I checked the source pages don’t say these people don’t want unsolicited email.</label></div>}
            <div className="field full"><label className="chk"><input type="checkbox" checked={attest} disabled={busy} onChange={e => setAttest(e.target.checked)} /> I confirm everyone in this file meets the consent basis above for {bName}, and this isn’t a bought, rented or scraped list.</label></div>
          </div>
          {err && <p className="err" role="alert">{err}</p>}
          {dry && <div className="tiles" style={{ marginTop: 8 }}>
            <div className="tile"><div className="k">New contacts</div><div className="v small">{n(dry.newContacts)}</div></div>
            <div className="tile"><div className="k">Added to this list</div><div className="v small">{n(dry.addedToList)}</div></div>
            <div className="tile"><div className="k">Already on the list</div><div className="v small">{n(dry.alreadyOnList)}</div></div>
            <div className="tile"><div className="k">Skipped</div><div className="v small">{n(dry.skipped)}</div></div>
            {dry.needsReview > 0 && <div className="tile"><div className="k">Will need review</div><div className="v small">{n(dry.needsReview)}</div></div>}
            {dry.risky > 0 && <div className="tile"><div className="k">Role addresses</div><div className="v small">{n(dry.risky)}</div></div>}
          </div>}
          {dry && Object.keys(dry.reasons).length > 0 && <ul className="muted" style={{ fontSize: 13 }}>{Object.entries(dry.reasons).map(([k, v]) => <li key={k}>{k}: {n(v)}</li>)}</ul>}
          <div className="form-actions">
            {finished ? <button className="btn primary" onClick={() => go(`email-list/${brand}`)}>Open the list</button> : <>
              <button className="btn" disabled={busy || dryBusy} onClick={dryRun}>{dryBusy ? 'Checking…' : 'Dry run'}</button>
              <button className="btn primary" disabled={busy || !dry} title={dry ? '' : 'Run the dry run first'} onClick={start}>{busy ? 'Importing…' : `Import ${n(body.length)} rows`}</button>
            </>}
          </div>
        </section>
      )}
      {progress && (
        <section className="card"><h3>{finished ? 'Import finished' : 'Importing…'}</h3>
          <div style={{ height: 10, background: 'var(--soft)', borderRadius: 99, overflow: 'hidden' }}><div style={{ width: `${(progress.done / progress.total) * 100}%`, height: '100%', background: 'var(--pink)', transition: 'width .3s' }} /></div>
          <div className="tiles" style={{ marginTop: 12 }}>
            <div className="tile"><div className="k">Added</div><div className="v small">{n(progress.added)}</div></div>
            <div className="tile"><div className="k">Already on the list</div><div className="v small">{n(progress.existing)}</div></div>
            <div className="tile"><div className="k">Skipped</div><div className="v small">{n(progress.skipped)}</div></div>
          </div>
          {problems.length > 0 && <DataTable rows={problems.slice(0, 200)} rowKey={p => `${p.row}-${p.email}`} empty="" columns={[{ label: 'Row', num: true, render: p => p.row }, { label: 'Email', render: p => p.email || '—' }, { label: 'Why it was skipped', render: p => p.message }]} />}
          {problems.length > 200 && <p className="muted">Showing the first 200 skipped rows.</p>}
        </section>
      )}
    </>
  );
}
