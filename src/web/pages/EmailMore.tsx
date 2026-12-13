import { useState } from 'react';
import { api } from '../api';
import { businessToday, fmtDate, fmtDateTime } from '../format';
import { href } from '../router';
import { isAdmin, useSession } from '../session';
import { Confirm, DataTable, DefList, Empty, FormModal, Loaded, Modal, PageHead, Pill, copyText, useLoad, useToast } from '../ui';
import { EmailNav } from './Email';
import { BrandSelect, n, nameOf, uploadAsset, useBrands, type Asset } from './emailShared';

const useBrand = (initial?: string) => {
  const brands = useBrands();
  const [sel, setSel] = useState(initial ?? '');
  const id = brands.data?.brands.some(b => b.id === sel) ? sel : brands.data?.brands[0]?.id ?? '';
  return { brands, id, setSel };
};

/* ---------------- Image library ---------------- */
export function EmailImages({ brand: initial }: { brand?: string }) {
  const { me } = useSession();
  const toast = useToast();
  const { brands, id: brand, setSel } = useBrand(initial);
  const list = useLoad(() => (brand ? api.get<{ assets: Asset[] }>(`/api/email/assets?brand=${brand}`) : Promise.resolve({ assets: [] })), [brand]);
  const [busy, setBusy] = useState(false), [canva, setCanva] = useState(false), [editing, setEditing] = useState<Asset | null>(null), [archiving, setArchiving] = useState<Asset | null>(null);
  const add = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    let ok = 0;
    for (const f of [...files]) { try { const r = await uploadAsset(brand, f, { canva }); ok += r.duplicate ? 0 : 1; } catch (e) { toast(`${f.name}: ${(e as Error).message}`); } }
    setBusy(false); if (ok) toast(`${ok} image${ok === 1 ? '' : 's'} added. Add alt text to each.`); list.reload();
  };
  return (
    <>
      <PageHead title="Email images" crumb={<a href={href('email')}>Email lists</a>} sub="Images for mailings and templates. For Canva designs: Share › Download as PNG or JPG, then upload here. An email can’t be only an image: keep the message in text." />
      <EmailNav active="email-images" />
      <Loaded state={brands}>{bs => !bs.brands.length ? <Empty>You don’t have access to any brand.</Empty> : (
        <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
          <BrandSelect brands={bs.brands} value={brand} onChange={setSel} />
          <label className="btn primary" style={{ cursor: 'pointer' }}>{busy ? 'Uploading…' : 'Upload images'}<input type="file" multiple accept="image/png,image/jpeg,image/gif" className="sr" disabled={busy} onChange={async e => { await add(e.target.files); e.target.value = ''; }} /></label>
          <label className="chk"><input type="checkbox" checked={canva} onChange={e => setCanva(e.target.checked)} /> Exported from Canva</label>
        </div>
      )}</Loaded>
      <p className="muted" style={{ fontSize: 12.5, marginTop: 0 }}>Up to 5 MB each; 600–1200 px wide is plenty. Location and camera details are removed. Once used in an email an image is public, so upload marketing images only, never client documents or photos of clients without permission.</p>
      <Loaded state={list}>{x => !x.assets.length ? <Empty>No images yet.</Empty> : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 12 }}>
          {x.assets.map(a => (
            <section key={a.id} className="card" style={{ margin: 0, padding: 8 }}>
              <img src={new URL(a.url).pathname} alt={a.alt} style={{ width: '100%', height: 130, objectFit: 'contain', background: '#f4f2f5', borderRadius: 6 }} />
              <div style={{ fontSize: 13, fontWeight: 600, marginTop: 6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</div>
              <div className="muted" style={{ fontSize: 12 }}>{a.width}×{a.height} · {Math.max(1, Math.round(a.size / 1024))} KB{a.source === 'canva' && ' · Canva'}</div>
              <div style={{ fontSize: 12 }}>{a.alt ? <span className="muted">Alt: {a.alt}</span> : <Pill cls="warn">No alt text</Pill>}</div>
              <div style={{ display: 'flex', gap: 4, marginTop: 6, flexWrap: 'wrap' }}>
                <button className="btn sm ghost" onClick={() => setEditing(a)}>Edit</button>
                <button className="btn sm ghost" onClick={() => copyText(a.url, toast)}>Copy link</button>
                {(isAdmin(me) || a.createdBy === me.id) && <button className="btn sm ghost" onClick={() => setArchiving(a)}>Archive</button>}
              </div>
            </section>
          ))}
        </div>
      )}</Loaded>
      {editing && <FormModal title="Image details" size="narrow" onClose={() => setEditing(null)} initial={editing}
        fields={[{ k: 'name', l: 'Name', req: true }, { k: 'alt', l: 'Alt text', help: 'Describe the image for people who can’t see it, for example “Flooded basement after a storm”.' }]}
        onSubmit={async v => { await api.patch(`/api/email/assets/${editing.id}`, { name: v.name, alt: v.alt ?? '' }); toast('Saved.'); list.reload(); }} />}
      {archiving && <Confirm title="Archive image" label="Archive" text="It leaves the library. It stays online, because emails already sent still show it." onClose={() => setArchiving(null)}
        onConfirm={async () => { await api.post(`/api/email/assets/${archiving.id}/archive`); toast('Archived.'); list.reload(); }} />}
    </>
  );
}

/* ---------------- Sign-up forms ---------------- */
type SignupForm = { number?: number | null;
  id: string; brand: string; name: string; fields: string[]; consentWording: string; wordingVersion: number; tags: string[]; directoryId: string | null; redirectUrl: string;
  allowedOrigins: string[]; status: string; submittedCount: number; confirmedCount: number; pending?: number; url: string; rev: number;
};
const FORM_FIELDS: [string, string][] = [['firstName', 'First name'], ['lastName', 'Last name'], ['company', 'Organization'], ['jobTitle', 'Job title'], ['city', 'City'], ['province', 'Province or state']];
const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/** HTML to paste into a website. Works without any other script; the small script marks when the page was opened. */
export function embedCode(f: SignupForm) {
  const labels = Object.fromEntries(FORM_FIELDS);
  return `<form action="${f.url}" method="post" class="momentum-signup">
  <label>Email <input type="email" name="email" required maxlength="254" autocomplete="email"></label>
${f.fields.map(k => `  <label>${labels[k]} <input name="${k}" maxlength="150"></label>`).join('\n')}
  <input type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px">
  <input type="hidden" name="_ts" value="">
  <label><input type="checkbox" name="consent" value="yes" required> ${escAttr(f.consentWording)}</label>
  <button type="submit">Subscribe</button>
</form>
<script>document.querySelectorAll('form.momentum-signup [name=_ts]').forEach(function (i) { i.value = Date.now(); });</script>`;
}

export function EmailForms() {
  const toast = useToast();
  const { brands } = useBrand();
  const list = useLoad(() => api.get<{ forms: SignupForm[]; canEdit: boolean }>('/api/email/forms'), []);
  const [editing, setEditing] = useState<SignupForm | 'new' | null>(null), [open, setOpen] = useState<SignupForm | null>(null);
  const bs = brands.data?.brands ?? [];
  const editBrand = editing && editing !== 'new' ? editing.brand : '';
  return (
    <>
      <PageHead title="Sign-up forms" crumb={<a href={href('email')}>Email lists</a>} sub="Forms for your websites. People are added only after they click the link in a confirmation email (double opt-in), which records their express consent with the exact wording they agreed to."
        actions={list.data?.canEdit ? <button className="btn primary" onClick={() => setEditing('new')}>New form</button> : undefined} />
      <EmailNav active="email-forms" />
      <Loaded state={list}>{x => (
        <DataTable rows={x.forms} rowKey={f => f.id} no={f => f.number} empty="No sign-up forms yet."
          columns={[
            { label: 'Form', render: f => <><button className="linkbtn" onClick={() => setOpen(f)}><strong>{f.name}</strong></button>{f.status !== 'Active' && <> <Pill cls="warn">{f.status}</Pill></>}<div className="muted">{nameOf(bs, f.brand)}</div></> },
            { label: 'Signed up', num: true, render: f => n(f.submittedCount) }, { label: 'Confirmed', num: true, render: f => n(f.confirmedCount) },
            { label: 'Waiting', num: true, render: f => n(f.pending ?? 0) },
            { label: '', render: f => <div className="acts-cell"><button className="btn sm ghost" onClick={() => setOpen(f)}>Embed code</button>{x.canEdit && <button className="btn sm ghost" onClick={() => setEditing(f)}>Edit</button>}</div> },
          ]} />
      )}</Loaded>
      {editing && <FormEditor form={editing === 'new' ? null : editing} brands={bs} brand={editBrand} onClose={() => setEditing(null)} onSaved={list.reload} />}
      {open && <FormDetail id={open.id} onClose={() => setOpen(null)} toast={toast} />}
    </>
  );
}

function FormEditor({ form, brands, onClose, onSaved }: { form: SignupForm | null; brands: { id: string; name: string }[]; brand: string; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [brand, setBrand] = useState(form?.brand ?? brands[0]?.id ?? '');
  const dirs = useLoad(() => (brand ? api.get<{ directories: { id: string; name: string; archivedAt: string | null }[] }>(`/api/email/directories?brand=${brand}`) : Promise.resolve({ directories: [] })), [brand]);
  const name = nameOf(brands as never, brand);
  return (
    <FormModal title={form ? `Edit: ${form.name}` : 'New sign-up form'} onClose={onClose}
      initial={form ? { ...form, tags: form.tags.join(', '), allowedOrigins: form.allowedOrigins.join('\n'), directoryId: form.directoryId ?? '' }
        : { brand, fields: ['firstName'], status: 'Active', consentWording: `Yes, send me emails from ${name}. I can unsubscribe at any time.` }}
      intro={!form ? <div className="field"><label htmlFor="fm-brand">Brand</label><select id="fm-brand" value={brand} onChange={e => setBrand(e.target.value)}>{brands.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div> : undefined}
      note="The wording must name the brand and say people can unsubscribe at any time. Never pre-tick the box. Changing the wording starts a new version; earlier sign-ups keep the wording they agreed to."
      fields={[
        { k: 'name', l: 'Name', req: true, help: 'Only staff see this, for example “Law Girl website footer”.' },
        { k: 'status', l: 'Status', t: 'select', blank: false, o: ['Active', 'Paused'] },
        { k: 'consentWording', l: 'Consent wording (next to the tick box)', t: 'textarea', rows: 3, req: true, full: true },
        { k: 'fields', l: 'Also ask for', t: 'multi', o: FORM_FIELDS },
        { k: 'tags', l: 'Tag new subscribers', help: 'Separate with commas.' },
        { k: 'directoryId', l: 'Add to directory', t: 'select', blank: 'None', o: (dirs.data?.directories ?? []).filter(d => !d.archivedAt).map(d => [d.id, d.name] as [string, string]) },
        { k: 'allowedOrigins', l: 'Websites the form is on', t: 'textarea', rows: 2, full: true, help: 'One per line, for example https://lawgirl.ca. The form only accepts sign-ups from these sites and from its own Momentum page.' },
        { k: 'redirectUrl', l: 'Thank-you page (optional)', t: 'url', full: true, help: 'Where people go after signing up and after confirming. Leave blank for Momentum’s own message.' },
      ]}
      onSubmit={async v => {
        const payload = {
          brand: form?.brand ?? brand, name: v.name, status: v.status, consentWording: v.consentWording, fields: v.fields ?? [],
          tags: String(v.tags ?? '').split(',').map(t => t.trim()).filter(Boolean), directoryId: v.directoryId || null,
          allowedOrigins: String(v.allowedOrigins ?? '').split(/\s+/).map(o => o.trim().replace(/\/$/, '')).filter(Boolean), redirectUrl: v.redirectUrl ?? '',
        };
        if (form) await api.put(`/api/email/forms/${form.id}`, { ...payload, rev: form.rev }); else await api.post('/api/email/forms', payload);
        toast('Form saved.'); onSaved();
      }} />
  );
}

function FormDetail({ id, onClose, toast }: { id: string; onClose: () => void; toast: (t: string) => void }) {
  const d = useLoad(() => api.get<{ form: SignupForm; recent: { email: string; createdAt: string; expiresAt: string; confirmedAt: string | null; pageUrl: string }[] }>(`/api/email/forms/${id}`), [id]);
  return (
    <Modal title="Sign-up form" onClose={onClose}>
      <Loaded state={d}>{x => {
        const code = embedCode(x.form);
        return (
          <>
            <DefList items={[['Name', x.form.name], ['Link to share', <a href={x.form.url} target="_blank" rel="noreferrer noopener">{x.form.url}</a>], ['Wording', `“${x.form.consentWording}” (version ${x.form.wordingVersion})`],
              ['Websites', x.form.allowedOrigins.join(', ') || 'Only its own Momentum page']]} />
            <h4>Embed code</h4>
            <p className="muted" style={{ fontSize: 12.5, marginTop: 0 }}>Paste this into an HTML block on the website and style it to match. Add the website above first, or sign-ups from it are refused.</p>
            <textarea readOnly rows={10} value={code} style={{ width: '100%', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12 }} />
            <div className="toolbar"><button className="btn sm" onClick={() => copyText(code, toast)}>Copy embed code</button></div>
            <h4>Recent sign-ups</h4>
            <DataTable rows={x.recent} rowKey={r => `${r.email}${r.createdAt}`} empty="Nobody yet."
              columns={[{ label: 'Email', render: r => r.email }, { label: 'Signed up', render: r => fmtDateTime(r.createdAt) },
                { label: 'Status', render: r => r.confirmedAt ? <Pill cls="ok">Confirmed</Pill> : r.expiresAt < new Date().toISOString() ? <Pill>Expired</Pill> : <Pill cls="warn">Waiting</Pill> }]} />
          </>
        );
      }}</Loaded>
    </Modal>
  );
}

/* ---------------- Calendar ---------------- */
type CalItem = { id: string; brand: string; name: string; subject: string; status: string; day: string; at: string; eligibleCount: number; recipientCount: number; sentCount: number };
const STATUS_DOT: Record<string, string> = { Scheduled: 'var(--violet, #6b4bc1)', Sending: 'var(--warn)', Paused: 'var(--bad)', Sent: 'var(--ok, #2e8b57)', Cancelled: '#999', Draft: '#999' };

export function EmailCalendar() {
  const brands = useBrands();
  const [month, setMonth] = useState(() => businessToday().slice(0, 7));
  const [y, m] = month.split('-').map(Number);
  const first = `${month}-01`, last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const cal = useLoad(() => api.get<{ mailings: CalItem[] }>(`/api/email/calendar?from=${first}&to=${last}`), [first, last]);
  const shift = (d: number) => { const t = new Date(Date.UTC(y, m - 1 + d, 1)); setMonth(t.toISOString().slice(0, 7)); };
  const startDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(), days = Number(last.slice(8));
  const cells = [...Array(startDow).fill(null), ...Array.from({ length: days }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`)];
  const today = businessToday();
  return (
    <>
      <PageHead title="Email calendar" crumb={<a href={href('email')}>Email lists</a>} sub="Every brand’s scheduled and sent mailings, so two brands don’t land in the same inboxes on the same morning. Times are Toronto time." />
      <EmailNav active="email-calendar" />
      <div className="toolbar" style={{ gap: 8 }}>
        <button className="btn sm" onClick={() => shift(-1)} aria-label="Previous month">‹</button>
        <strong style={{ minWidth: 150, textAlign: 'center' }}>{new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString('en-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' })}</strong>
        <button className="btn sm" onClick={() => shift(1)} aria-label="Next month">›</button>
        <button className="btn sm ghost" onClick={() => setMonth(today.slice(0, 7))}>This month</button>
      </div>
      <Loaded state={cal}>{x => {
        const byDay = new Map<string, CalItem[]>();
        for (const it of x.mailings) byDay.set(it.day, [...(byDay.get(it.day) ?? []), it]);
        return (
          <div role="grid" aria-label="Mailings by day" style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: 4 }}>
            {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => <div key={d} className="muted" style={{ fontSize: 12, textAlign: 'center' }}>{d}</div>)}
            {cells.map((day, i) => {
              const items = day ? byDay.get(day) ?? [] : [];
              const clash = new Set(items.filter(it => it.status !== 'Cancelled').map(it => it.brand)).size > 1;
              return (
                <div key={day ?? `x${i}`} role="gridcell" style={{ minHeight: 92, border: '1px solid var(--line)', borderRadius: 6, padding: 4, background: day === today ? 'var(--soft)' : day ? '#fff' : 'transparent', opacity: day ? 1 : 0 }}>
                  {day && <div style={{ fontSize: 12, display: 'flex', justifyContent: 'space-between' }}><span>{Number(day.slice(8))}</span>{clash && <span title="More than one brand sends this day" style={{ color: 'var(--warn)' }}>⚠</span>}</div>}
                  {items.map(it => (
                    <a key={it.id} href={href(`mailing/${it.id}`)} title={`${nameOf(brands.data?.brands, it.brand)}: ${it.name} (${it.status})`} style={{ display: 'block', fontSize: 11.5, lineHeight: 1.3, margin: '2px 0', padding: '2px 4px', borderRadius: 4, background: '#f4f2f5', borderLeft: `3px solid ${STATUS_DOT[it.status] ?? '#999'}`, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textDecoration: it.status === 'Cancelled' ? 'line-through' : undefined }}>
                      {new Date(it.at).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Toronto' })} {nameOf(brands.data?.brands, it.brand)}: {it.name}
                    </a>
                  ))}
                </div>
              );
            })}
          </div>
        );
      }}</Loaded>
      <p className="muted" style={{ fontSize: 12 }}>Mailings appear once they’re scheduled. ⚠ marks days when more than one brand sends.</p>
    </>
  );
}

/* ---------------- Analytics ---------------- */
type Sums = { mailings: number; sent: number; delivered: number; clicked: number; opened: number; bounced: number; complaints: number; unsubscribed: number };
type BrandStats = { id: string; name: string; last30: Sums; byMonth: (Sums & { month: string })[]; campaigns: (Sums & { id: string; name: string })[]; breaker: { sent: number; complaints: number; rate: number; tripped: boolean } };
const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(a / b < 0.01 && a ? 2 : 1)}%` : '—');

export function EmailAnalytics() {
  const { me } = useSession();
  const toast = useToast();
  const [brand, setBrand] = useState('');
  const brands = useBrands();
  const d = useLoad(() => api.get<{ brands: BrandStats[] }>(`/api/email/analytics${brand ? `?brand=${brand}` : ''}`), [brand]);
  return (
    <>
      <PageHead title="Email analytics" crumb={<a href={href('email')}>Email lists</a>} sub="Results across mailings. Click rates are on delivered emails. Totals go to the Command Centre’s results every hour as “Momentum email”."
        actions={isAdmin(me) ? <button className="btn" onClick={async () => { const r = await api.post<{ figures: number }>('/api/email/analytics/feed'); toast(`${r.figures} figures sent to the Command Centre.`); }}>Update Command Centre now</button> : undefined} />
      <EmailNav active="email-analytics" />
      <Loaded state={brands}>{bs => <div className="toolbar"><select aria-label="Brand" value={brand} onChange={e => setBrand(e.target.value)}><option value="">All my brands</option>{bs.brands.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>}</Loaded>
      <Loaded state={d}>{x => (
        <>
          <section className="card"><h3>Last 30 days</h3>
            <DataTable rows={x.brands} rowKey={b => b.id} empty="No brands."
              columns={[
                { label: 'Brand', render: b => <><strong>{b.name}</strong>{b.breaker.tripped && <> <Pill cls="bad">Complaints too high</Pill></>}</> },
                { label: 'Mailings', num: true, render: b => n(b.last30.mailings) }, { label: 'Sent', num: true, render: b => n(b.last30.sent) },
                { label: 'Delivered', num: true, render: b => pct(b.last30.delivered, b.last30.sent) }, { label: 'Clicked', num: true, render: b => pct(b.last30.clicked, b.last30.delivered) },
                { label: 'Unsubscribed', num: true, render: b => pct(b.last30.unsubscribed, b.last30.sent) },
                { label: 'Bounced', num: true, render: b => <span style={{ color: b.last30.sent && b.last30.bounced / b.last30.sent > 0.02 ? 'var(--bad)' : undefined }}>{pct(b.last30.bounced, b.last30.sent)}</span> },
                { label: 'Spam reports', num: true, render: b => <span style={{ color: b.last30.sent && b.last30.complaints / b.last30.sent > 0.001 ? 'var(--bad)' : undefined }}>{pct(b.last30.complaints, b.last30.sent)}</span> },
              ]} />
            <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>Keep bounces under 2% and spam reports under 0.1%. Above 0.1% over 7 days, a brand’s new mailings need Jasmine’s approval to start.</p>
          </section>
          {x.brands.filter(b => b.byMonth.length).map(b => (
            <section className="card" key={b.id}><h3>{b.name} by month</h3>
              <DataTable rows={[...b.byMonth].reverse()} rowKey={r => r.month} empty=""
                columns={[
                  { label: 'Month', render: r => fmtDate(`${r.month}-15`).replace(/ \d+,/, '') }, { label: 'Mailings', num: true, render: r => n(r.mailings) }, { label: 'Sent', num: true, render: r => n(r.sent) },
                  { label: 'Delivered', num: true, render: r => pct(r.delivered, r.sent) }, { label: 'Clicked', num: true, render: r => pct(r.clicked, r.delivered) },
                  { label: 'Unsubscribed', num: true, render: r => n(r.unsubscribed) }, { label: 'Bounced', num: true, render: r => n(r.bounced) }, { label: 'Spam reports', num: true, render: r => n(r.complaints) },
                ]} />
              {b.campaigns.length > 0 && <><h4>By campaign</h4>
                <DataTable rows={b.campaigns} rowKey={r => r.id} empty="" columns={[{ label: 'Campaign', render: r => r.name }, { label: 'Mailings', num: true, render: r => n(r.mailings) }, { label: 'Sent', num: true, render: r => n(r.sent) }, { label: 'Clicked', num: true, render: r => pct(r.clicked, r.delivered) }]} /></>}
            </section>
          ))}
        </>
      )}</Loaded>
    </>
  );
}

/* ---------------- Custom fields (on a brand's list) ---------------- */
export type CustomField = { key: string; label: string; type: 'text' | 'number' | 'date' };
export function useFields(brand: string) {
  return useLoad(() => api.get<{ fields: CustomField[] }>(`/api/email/fields/${brand}`), [brand]);
}
export function CustomFieldsCard({ brand }: { brand: string }) {
  const { me } = useSession();
  const toast = useToast();
  const f = useFields(brand);
  const [editing, setEditing] = useState(false);
  return (
    <Loaded state={f}>{x => (
      <section className="card"><h3>Custom fields {isAdmin(me) && <button className="btn sm" onClick={() => setEditing(true)}>Edit fields</button>}</h3>
        <p className="muted" style={{ marginTop: 0 }}>Extra details for this brand’s contacts, for example a renewal date or membership level. Use them in segments and in emails as {'{{custom.key}}'}.</p>
        {!x.fields.length ? <p className="muted">None yet.</p> : <DataTable rows={x.fields} rowKey={r => r.key} empty="" columns={[{ label: 'Field', render: r => r.label }, { label: 'Merge tag', render: r => <code>{`{{custom.${r.key}}}`}</code> }, { label: 'Type', render: r => r.type }]} />}
        {editing && <FieldsEditor brand={brand} fields={x.fields} onClose={() => setEditing(false)} onSaved={() => { toast('Fields saved.'); f.reload(); }} />}
      </section>
    )}</Loaded>
  );
}
function FieldsEditor({ brand, fields, onClose, onSaved }: { brand: string; fields: CustomField[]; onClose: () => void; onSaved: () => void }) {
  const [rows, setRows] = useState<CustomField[]>(fields.length ? fields : [{ key: '', label: '', type: 'text' }]);
  const [err, setErr] = useState('');
  const set = (i: number, p: Partial<CustomField>) => setRows(r => r.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const keyOf = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1').slice(0, 40);
  return (
    <Modal title="Custom fields" onClose={onClose}>
      <p className="muted" style={{ marginTop: 0 }}>Removing a field hides it; values already stored stay on the contact. Keys can’t contain spaces.</p>
      {rows.map((r, i) => (
        <div key={i} className="toolbar" style={{ gap: 6 }}>
          <input aria-label="Label" placeholder="Label, e.g. Renewal date" value={r.label} onChange={e => set(i, { label: e.target.value, key: fields.some(f => f.key === r.key) ? r.key : keyOf(e.target.value) })} />
          <input aria-label="Key" placeholder="key" value={r.key} disabled={fields.some(f => f.key === r.key)} onChange={e => set(i, { key: e.target.value })} style={{ width: 150 }} />
          <select aria-label="Type" value={r.type} onChange={e => set(i, { type: e.target.value as CustomField['type'] })}><option value="text">Text</option><option value="number">Number</option><option value="date">Date</option></select>
          <button className="btn sm ghost" aria-label="Remove field" onClick={() => setRows(x => x.filter((_, j) => j !== i))}>✕</button>
        </div>
      ))}
      <button className="btn sm" onClick={() => setRows(r => [...r, { key: '', label: '', type: 'text' }])}>+ Field</button>
      {err && <p className="err" role="alert">{err}</p>}
      <div className="form-actions"><button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn primary" onClick={async () => { try { await api.put(`/api/email/fields/${brand}`, { fields: rows.filter(r => r.label.trim() || r.key.trim()) }); onSaved(); onClose(); } catch (e) { setErr((e as Error).message); } }}>Save</button></div>
    </Modal>
  );
}

/** Custom values on one contact (subscriber detail). */
export function CustomValues({ brand, subscriberId }: { brand: string; subscriberId: string }) {
  const toast = useToast();
  const d = useLoad(() => api.get<{ fields: CustomField[]; values: Record<string, string> }>(`/api/email/subscribers/${subscriberId}/custom?brand=${brand}`), [brand, subscriberId]);
  const [editing, setEditing] = useState(false);
  return (
    <Loaded state={d}>{x => !x.fields.length ? null : (
      <>
        <h4>Custom fields <button className="btn sm ghost" onClick={() => setEditing(true)}>Edit</button></h4>
        <DefList items={x.fields.map(f => [f.label, x.values[f.key] || '—'] as [string, string])} />
        {editing && <FormModal title="Custom fields" size="narrow" onClose={() => setEditing(false)} initial={x.values}
          fields={x.fields.map(f => ({ k: f.key, l: f.label, t: f.type === 'date' ? 'date' as const : f.type === 'number' ? 'number' as const : undefined }))}
          onSubmit={async v => { await api.put(`/api/email/subscribers/${subscriberId}/custom`, { brand, values: Object.fromEntries(x.fields.map(f => [f.key, v[f.key] == null ? '' : String(v[f.key])])) }); toast('Saved.'); d.reload(); }} />}
      </>
    )}</Loaded>
  );
}
