import { useEffect, useMemo, useState } from 'react';
import { checkMailing, renderEmail, type Block, type Check, type MailContent, type Sender } from '../../shared/email';
import { api } from '../api';
import { DeleteRecord } from '../DeleteRecord';
import { fmtDateTime } from '../format';
import { go, href } from '../router';
import { useSession } from '../session';
import { Confirm, DataTable, FormModal, Loaded, PageHead, Pill, Status, useLoad, useToast } from '../ui';
import { EmailNav, SetupBanner } from './Email';
import { BlockEditor, STARTER_BLOCKS, n, nameOf, useBrands } from './emailShared';

type Audience = { all: boolean; segments: string[]; tags: string[]; directories: string[]; exclude: { segments: string[]; tags: string[] } };
type Mailing = { number?: number | null;
  id: string; brand: string; name: string; subject: string; preheader: string; format: 'markdown' | 'html'; body: string; blocks: Block[] | null; campaignId: string | null; campaignName: string | null; status: string;
  approvalStatus: string; automationId: string | null; audience: Audience; relevance: string[]; purpose: 'marketing' | 'service'; createdBy: string; createdByName: string; editedByName: string | null;
  scheduledAt: string | null; startedAt: string | null; finishedAt: string | null; pauseReason: string; recipientCount: number; blockedCount: number | null; sentCount: number; failedCount: number; deliveredCount: number; clickCount: number;
  bounceCount: number; complaintCount: number; unsubscribeCount: number; sentByName: string | null; updatedAt: string; rev: number;
};
type Summary = { matched: number; eligible: number; blocked: { reason: string; count: number }[] };
type Approval = { id: string; action: string; role: string; comment: string; actorName: string; at: string };
type Detail = {
  mailing: Mailing; sender: (Sender & { dailyLimit?: number }) | null; checks: Check[]; audience: number; audienceDetail: Summary | null; remaining: number; approvals: Approval[];
  problems: { email: string; status: string; error: string; bounced: number; complained: number }[]; providerReady: boolean; readiness: string; needsLicensee: boolean;
  can: { review: boolean; license: boolean; send: boolean };
  breaker: { sent: number; complaints: number; rate: number; tripped: boolean; overriddenAt: string | null; canOverride: boolean } | null;
};
type Report = {
  counts: Record<string, number>; totals: { sent: number; delivered: number; clicked: number; opened: number; bounced: number; complaints: number; unsubscribed: number };
  skipped: { reason: string; count: number; sample: string[] }[]; links: { url: string; clicks: number; people: number }[]; domains: { domain: string; sent: number; delivered: number; bounced: number; clicked: number }[];
};

const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(a / b < 0.01 ? 2 : 1)}%` : '—');
const STATUS_PILL: Record<string, string> = { Draft: '', Scheduled: 'info', Sending: 'warn', Paused: 'bad', Sent: 'ok', Cancelled: '' };
const APPROVAL_PILL: Record<string, string> = { 'Not submitted': '', 'In review': 'info', Approved: 'ok', 'Changes requested': 'warn' };
const MStatus = ({ s }: { s: string }) => <Pill cls={STATUS_PILL[s] ?? ''}>{s}</Pill>;
const ACTION_TEXT: Record<string, string> = { submitted: 'Sent for review', approved: 'Approved', changes_requested: 'Asked for changes', withdrawn: 'Withdrawn' };

export function Mailings() {
  const toast = useToast();
  const brands = useBrands();
  const list = useLoad(() => api.get<{ mailings: Mailing[] }>('/api/email/mailings'), []);
  const templates = useLoad(() => api.get<{ templates: { id: string; brand: string | null; name: string; status: string }[] }>('/api/email/templates'), []);
  const [creating, setCreating] = useState(false);
  const bs = brands.data?.brands ?? [];
  return (
    <>
      <PageHead title="Mailings" sub="Mass emails for each brand. Staff write drafts and test them; a reviewer approves (and a lawyer for JD Law); an administrator or marketing manager sends."
        actions={bs.length ? <button className="btn primary" onClick={() => setCreating(true)}>New mailing</button> : undefined} />
      <EmailNav active="mailings" />
      <Loaded state={list}>{d => (
        <DataTable rows={d.mailings} rowKey={m => m.id} no={m => m.number} empty="No mailings yet."
          search={{ placeholder: 'Search mailings', text: m => [m.name, m.subject, nameOf(bs, m.brand)].join(' ') }}
          columns={[
            { label: 'Mailing', render: m => <><a href={href(`mailing/${m.id}`)}><strong>{m.name}</strong></a><div className="muted">{m.subject || 'No subject yet'}</div></> },
            { label: 'Brand', render: m => nameOf(bs, m.brand) },
            { label: 'Status', render: m => <><MStatus s={m.status} />{m.status === 'Draft' && <> <Pill cls={APPROVAL_PILL[m.approvalStatus] ?? ''}>{m.approvalStatus}</Pill></>}{m.status === 'Scheduled' && <div className="muted">{fmtDateTime(m.scheduledAt)}</div>}{m.pauseReason && ['Paused', 'Draft'].includes(m.status) && <div className="muted">{m.pauseReason}</div>}</> },
            { label: 'Sent', num: true, render: m => m.recipientCount ? `${n(m.sentCount)} / ${n(m.recipientCount)}` : '—' },
            { label: 'Clicked', num: true, render: m => m.sentCount ? pct(m.clickCount, m.sentCount) : '—' },
            { label: 'Unsubscribed', num: true, render: m => m.sentCount ? pct(m.unsubscribeCount, m.sentCount) : '—' },
            { label: 'Bounced', num: true, render: m => m.sentCount ? pct(m.bounceCount, m.sentCount) : '—' },
            { label: 'Spam reports', num: true, render: m => m.sentCount ? pct(m.complaintCount, m.sentCount) : '—' },
          ]} />
      )}</Loaded>
      {creating && <FormModal title="New mailing" size="narrow" onClose={() => setCreating(false)} initial={{ brand: bs[0]?.id, start: 'blocks' }}
        fields={[{ k: 'brand', l: 'Brand', t: 'select', req: true, blank: false, o: bs.map(b => [b.id, b.name] as [string, string]) }, { k: 'name', l: 'Internal name', req: true, help: 'Only staff see this, for example “Before Disaster Strikes: week 1”.' },
          { k: 'start', l: 'Start from', t: 'select', blank: false, o: [['blocks', 'Blocks (recommended)'], ['markdown', 'Simple text'], ['html', 'Pasted HTML']] as [string, string][] },
          { k: 'templateId', l: 'Template', t: 'select', blank: 'None', when: v => v.start === 'blocks', o: (templates.data?.templates ?? []).filter(t => t.status !== 'Archived').map(t => [t.id, `${t.name}${t.brand ? '' : ' (shared)'}${t.status === 'Approved' ? '' : ' · draft'}`] as [string, string]) }]}
        onSubmit={async v => {
          const r = await api.post<{ id: string }>('/api/email/mailings', {
            brand: v.brand, name: v.name, subject: '', preheader: '', format: v.start === 'html' ? 'html' : 'markdown', body: v.start === 'markdown' ? STARTER : '',
            blocks: v.start === 'blocks' && !v.templateId ? STARTER_BLOCKS : null, ...(v.start === 'blocks' && v.templateId ? { templateId: v.templateId } : {}), audience: { all: true },
          });
          toast('Draft created.'); go(`mailing/${r.id}`);
        }} />}
    </>
  );
}

const STARTER = `# Hello {{first_name|there}},

Write your message here. Keep it personal and useful: a few short paragraphs read better than one long one.

**Bold**, *italic* and [links](https://example.com) work like this. Start a line with "- " for a list:

- First point
- Second point

[[Button text|https://example.com]]

Warmly,
The team`;

const SAMPLE = { email: 'pat.sample@example.com', firstName: 'Pat', lastName: 'Sample', company: 'Sample Co', jobTitle: 'Adjuster', province: 'ON' };
const PLACEHOLDER_SENDER = (brand: string, name: string): Sender => ({ brand, fromName: name, fromEmail: '', replyTo: '', postalAddress: '(Postal address from the sender settings)', contactLine: '(Contact line)', logoUrl: '', accent: '#C14B8A', footerNote: '' });
type Form = MailContent & { name: string; campaignId: string; audience: Audience; relevance: string; purpose: 'marketing' | 'service' };

function AudiencePicker({ brand, value, onChange, disabled }: { brand: string; value: Audience; onChange: (a: Audience) => void; disabled: boolean }) {
  const segs = useLoad(() => api.get<{ segments: { id: string; name: string }[] }>(`/api/email/segments?brand=${brand}`), [brand]);
  const tags = useLoad(() => api.get<{ tags: { id: string; name: string; members: number }[] }>(`/api/email/tags?brand=${brand}`), [brand]);
  const dirs = useLoad(() => api.get<{ directories: { id: string; name: string; members: number }[] }>(`/api/email/directories?brand=${brand}`), [brand]);
  const multi = (label: string, opts: { id: string; name: string }[], sel: string[], set: (v: string[]) => void) => (
    <div className="field"><label>{label}</label>
      <select multiple disabled={disabled} value={sel} onChange={e => set([...e.target.selectedOptions].map(o => o.value))} style={{ minHeight: 70 }}>{opts.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
    </div>
  );
  return (
    <div className="fgrid">
      <div className="field full"><label className="chk"><input type="checkbox" checked={value.all} disabled={disabled} onChange={e => onChange({ ...value, all: e.target.checked })} /> Everyone on the list</label></div>
      {!value.all && <>
        {multi('Segments', segs.data?.segments ?? [], value.segments, v => onChange({ ...value, segments: v }))}
        {multi('Tags', tags.data?.tags ?? [], value.tags, v => onChange({ ...value, tags: v }))}
        {multi('Directories', dirs.data?.directories ?? [], value.directories, v => onChange({ ...value, directories: v }))}
      </>}
      {multi('Leave out segments', segs.data?.segments ?? [], value.exclude.segments, v => onChange({ ...value, exclude: { ...value.exclude, segments: v } }))}
      {multi('Leave out tags', tags.data?.tags ?? [], value.exclude.tags, v => onChange({ ...value, exclude: { ...value.exclude, tags: v } }))}
      <small className="full muted">Ctrl-click (Cmd-click on a Mac) to choose more than one. Anyone matching a segment, tag or directory is included.</small>
    </div>
  );
}

function ReportView({ id }: { id: string }) {
  const r = useLoad(() => api.get<Report>(`/api/email/mailings/${id}/report`), [id]);
  return (
    <Loaded state={r}>{x => (
      <section className="card"><h3>Report</h3>
        <div className="tiles">
          <div className="tile"><div className="k">Delivered</div><div className="v small">{n(x.totals.delivered)} · {pct(x.totals.delivered, x.totals.sent)}</div></div>
          <div className="tile"><div className="k">Clicked</div><div className="v small">{n(x.totals.clicked)} · {pct(x.totals.clicked, x.totals.sent)}</div></div>
          {x.totals.opened > 0 && <div className="tile"><div className="k">Opened</div><div className="v small">{n(x.totals.opened)}</div></div>}
        </div>
        {x.skipped.length > 0 && <><h4>Not sent, and why</h4>
          <DataTable rows={x.skipped} rowKey={s => s.reason} empty="" columns={[{ label: 'Reason', render: s => s.reason }, { label: 'People', num: true, render: s => n(s.count) }, { label: 'For example', render: s => <span className="muted">{s.sample.slice(0, 5).join(', ')}</span> }]} /></>}
        {x.links.length > 0 && <><h4>Links clicked</h4>
          <DataTable rows={x.links} rowKey={l => l.url} empty="" columns={[{ label: 'Link', render: l => <span style={{ wordBreak: 'break-all' }}>{l.url}</span> }, { label: 'Clicks', num: true, render: l => n(l.clicks) }, { label: 'People', num: true, render: l => n(l.people) }]} /></>}
        {x.domains.length > 0 && <><h4>By mailbox provider</h4>
          <DataTable rows={x.domains} rowKey={d => d.domain} empty="" columns={[{ label: 'Domain', render: d => d.domain }, { label: 'Sent', num: true, render: d => n(d.sent) }, { label: 'Delivered', num: true, render: d => pct(d.delivered, d.sent) }, { label: 'Bounced', num: true, render: d => pct(d.bounced, d.sent) }, { label: 'Clicked', num: true, render: d => pct(d.clicked, d.sent) }]} /></>}
      </section>
    )}</Loaded>
  );
}

export function MailingDetail({ id }: { id: string }) {
  useSession();
  const toast = useToast();
  const brands = useBrands();
  const d = useLoad(() => api.get<Detail>(`/api/email/mailings/${id}`), [id]);
  const campaigns = useLoad(() => api.get<{ campaigns: { id: string; name: string; brand: string }[] }>('/api/marketing/campaigns').catch(() => ({ campaigns: [] })), []);
  const empty: Form = { name: '', subject: '', preheader: '', format: 'markdown', body: '', blocks: null, campaignId: '', audience: { all: true, segments: [], tags: [], directories: [], exclude: { segments: [], tags: [] } }, relevance: '', purpose: 'marketing' };
  const [form, setForm] = useState<Form>(empty);
  const [dirty, setDirty] = useState(false), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const [confirm, setConfirm] = useState<'' | 'override' | 'send' | 'schedule' | 'pause' | 'resume' | 'cancel' | 'submit' | 'approve' | 'request-changes' | 'withdraw'>('');
  const [when, setWhen] = useState('');
  const m = d.data?.mailing;
  useEffect(() => {
    if (m) {
      setForm({ name: m.name, subject: m.subject, preheader: m.preheader, format: m.format, body: m.body, blocks: m.blocks, campaignId: m.campaignId ?? '', audience: { ...empty.audience, ...m.audience, exclude: { ...empty.audience.exclude, ...(m.audience.exclude ?? {}) } }, relevance: m.relevance.join(', '), purpose: m.purpose });
      setDirty(false);
    }
  }, [m?.rev, m?.id]);
  // Watch progress while it sends.
  useEffect(() => { if (m && ['Sending', 'Scheduled'].includes(m.status)) { const t = setInterval(d.reload, 15_000); return () => clearInterval(t); } }, [m?.status, d.reload]);
  const draft = m?.status === 'Draft';
  const brandName = m ? nameOf(brands.data?.brands, m.brand) : '';
  const sender = d.data?.sender ?? (m ? PLACEHOLDER_SENDER(m.brand, brandName) : null);
  const checks = useMemo(() => (m ? checkMailing(form, d.data?.sender ?? null) : []), [form, d.data?.sender, m]);
  const preview = useMemo(() => (sender ? renderEmail(sender, form, SAMPLE, { unsubscribe: '#unsubscribe', preferences: '#preferences' }) : null), [sender, form]);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => { setForm(f => ({ ...f, [k]: v })); setDirty(true); };
  const save = async () => {
    setBusy(true); setErr('');
    try {
      await api.patch(`/api/email/mailings/${id}`, { brand: m!.brand, name: form.name, subject: form.subject, preheader: form.preheader, format: form.format, body: form.body, blocks: form.blocks, campaignId: form.campaignId || null,
        audience: form.audience, relevance: form.relevance.split(',').map(s => s.trim()).filter(Boolean), purpose: form.purpose, rev: m!.rev });
      toast(m!.approvalStatus === 'Not submitted' ? 'Saved.' : 'Saved. The mailing needs approving again.'); d.reload(); return true;
    } catch (e) { setErr((e as Error).message); return false; } finally { setBusy(false); }
  };
  const test = async () => {
    if (dirty && !(await save())) return;
    try { const r = await api.post<{ to: string }>(`/api/email/mailings/${id}/test`); toast(`Test sent to ${r.to}. Check your inbox and spam folder.`); } catch (e) { setErr((e as Error).message); }
  };
  const act = async (action: string, extra: Record<string, unknown> = {}) => {
    const r = await api.post<{ approved?: boolean; waitingFor?: string }>(`/api/email/mailings/${id}/${action}`, { rev: m!.rev, ...extra });
    toast(action === 'send' ? (extra.scheduledAt ? 'Scheduled.' : 'Sending has started. Messages go out every minute.') : action === 'approve' ? (r.approved ? 'Approved. It can be sent now.' : `Approved. Still waiting for ${r.waitingFor}.`) : 'Done.');
    d.reload();
  };
  const blocks = checks.filter(c => c.level === 'block'), warns = checks.filter(c => c.level === 'warn');
  return (
    <Loaded state={d}>{x => {
      const ml = x.mailing, approved = ml.approvalStatus === 'Approved';
      const canSubmit = draft && ['Not submitted', 'Changes requested'].includes(ml.approvalStatus);
      const sendable = draft && approved && !dirty && blocks.length === 0 && x.can.send && !x.readiness;
      return (
        <>
          <PageHead title={ml.name} crumb={ml.automationId ? <a href={href(`email-automation/${ml.automationId}`)}>Automation</a> : <a href={href('mailings')}>Mailings</a>} sub={<>{brandName} · <MStatus s={ml.status} />{draft && <> <Pill cls={APPROVAL_PILL[ml.approvalStatus] ?? ''}>{ml.approvalStatus}</Pill></>}{ml.status === 'Scheduled' && ` for ${fmtDateTime(ml.scheduledAt)}`}</>}
            actions={<>
              {!ml.automationId && <button className="btn ghost" onClick={async () => { const r = await api.post<{ id: string }>(`/api/email/mailings/${id}/duplicate`); go(`mailing/${r.id}`); }}>Duplicate</button>}
              {draft && <><button className="btn" disabled={busy} onClick={test}>Send me a test</button><button className="btn" disabled={busy || !dirty} onClick={save}>{busy ? 'Saving…' : 'Save'}</button></>}
              {draft && x.can.send && <><button className="btn" disabled={!sendable} onClick={() => setConfirm('schedule')}>Schedule</button><button className="btn primary" disabled={!sendable} onClick={() => setConfirm('send')}>Send now</button></>}
              {x.can.send && ml.status === 'Sending' && <button className="btn" onClick={() => setConfirm('pause')}>Pause</button>}
              {x.can.send && ml.status === 'Paused' && <button className="btn primary" onClick={() => setConfirm('resume')}>Resume</button>}
              {x.can.send && ['Scheduled', 'Sending', 'Paused'].includes(ml.status) && <button className="btn danger" onClick={() => setConfirm('cancel')}>{ml.status === 'Scheduled' ? 'Unschedule' : 'Cancel the rest'}</button>}
              <DeleteRecord type="mailing" id={ml.id} small={false} onDone={() => go('mailings')} />
            </>} />
          <EmailNav active="mailings" />
          {!x.providerReady && <SetupBanner />}
          {ml.pauseReason && ['Paused', 'Draft'].includes(ml.status) && <p className="warnbox">{ml.pauseReason}</p>}
          {err && <p className="err" role="alert" style={{ marginBottom: 12 }}>{err}</p>}
          {!draft && ml.status !== 'Scheduled' && (
            <div className="tiles">
              <div className="tile"><div className="k">Sent</div><div className="v small">{n(ml.sentCount)} of {n(ml.recipientCount)}</div>{x.remaining > 0 && <div className="muted" style={{ fontSize: 12 }}>{n(x.remaining)} waiting (daily limit or queue)</div>}{!!ml.blockedCount && <div className="muted" style={{ fontSize: 12 }}>{n(ml.blockedCount)} not eligible</div>}</div>
              <div className="tile"><div className="k">Unsubscribed</div><div className="v small">{n(ml.unsubscribeCount)} · {pct(ml.unsubscribeCount, ml.sentCount)}</div></div>
              <div className="tile"><div className="k">Bounced</div><div className="v small">{n(ml.bounceCount)} · {pct(ml.bounceCount, ml.sentCount)}</div><div className="muted" style={{ fontSize: 12 }}>Keep under 2%</div></div>
              <div className="tile"><div className="k">Spam reports</div><div className="v small">{n(ml.complaintCount)} · {pct(ml.complaintCount, ml.sentCount)}</div><div className="muted" style={{ fontSize: 12 }}>Keep under 0.1%</div></div>
            </div>
          )}
          <div className="cols2">
            <div>
              <section className="card">
                <h3>Message</h3>
                <div className="fgrid">
                  <div className="field"><label htmlFor="ml-name">Internal name</label><input id="ml-name" value={form.name} disabled={!draft} onChange={e => set('name', e.target.value)} /></div>
                  <div className="field"><label htmlFor="ml-camp">Campaign</label><select id="ml-camp" value={form.campaignId} disabled={!draft} onChange={e => set('campaignId', e.target.value)}><option value="">None</option>{(campaigns.data?.campaigns ?? []).filter(c => c.brand === brandName).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
                  <div className="field full"><label htmlFor="ml-subj">Subject</label><input id="ml-subj" value={form.subject} disabled={!draft} maxLength={200} onChange={e => set('subject', e.target.value)} /><small>{form.subject.length} characters. Use {'{{first_name}}'} to personalise.</small></div>
                  <div className="field full"><label htmlFor="ml-pre">Preview text</label><input id="ml-pre" value={form.preheader} disabled={!draft} maxLength={200} onChange={e => set('preheader', e.target.value)} /><small>Shown after the subject in the inbox.</small></div>
                  {form.blocks ? <div className="field full"><label>Content</label><BlockEditor blocks={form.blocks} brand={ml.brand} disabled={!draft} onChange={b => set('blocks', b)} /></div> : <>
                    <div className="field full"><label htmlFor="ml-fmt">Format</label>
                      <select id="ml-fmt" value={form.format} disabled={!draft} onChange={e => set('format', e.target.value as Form['format'])}><option value="markdown">Simple (headings, bold, links, buttons)</option><option value="html">HTML (paste a design from another tool)</option></select></div>
                    <div className="field full"><label htmlFor="ml-body">Body</label><textarea id="ml-body" rows={18} value={form.body} disabled={!draft} onChange={e => set('body', e.target.value)} style={{ fontFamily: form.format === 'html' ? 'ui-monospace, Consolas, monospace' : undefined, fontSize: form.format === 'html' ? 12.5 : undefined }} />
                      <small>{form.format === 'markdown' ? '# Heading · **bold** · *italic* · [link](https://…) · ![image](https://…) · - list item · [[Button|https://…]] · {{first_name|there}}' : 'The footer with your postal address and unsubscribe link is added automatically.'}</small></div>
                  </>}
                </div>
              </section>
              <section className="card"><h3>Audience</h3>
                <AudiencePicker brand={ml.brand} value={form.audience} disabled={!draft} onChange={a => set('audience', a)} />
                <div className="fgrid">
                  <div className="field full"><label htmlFor="ml-rel">Relevant to (organization types or industries)</label><input id="ml-rel" value={form.relevance} disabled={!draft} placeholder="adjuster, broker, insurance" onChange={e => set('relevance', e.target.value)} />
                    <small>Required to reach people whose address was published or disclosed: they’re only emailed when their organization type or industry is in this list.</small></div>
                  <div className="field"><label htmlFor="ml-purpose">Kind of message</label><select id="ml-purpose" value={form.purpose} disabled={!draft} onChange={e => set('purpose', e.target.value as Form['purpose'])}><option value="marketing">Marketing</option><option value="service">Service notice (no promotion)</option></select></div>
                </div>
                {x.audienceDetail && <div className="infobox" style={{ marginTop: 8 }}>
                  {dirty && <div className="muted" style={{ fontSize: 12 }}>Save to update these numbers.</div>}
                  <strong>{n(x.audienceDetail.eligible)}</strong> can be emailed now{x.audienceDetail.matched > x.audienceDetail.eligible && <> of {n(x.audienceDetail.matched)} in this audience</>}{x.sender?.dailyLimit ? `, up to ${n(x.sender.dailyLimit)} a day` : ''}.
                  {x.audienceDetail.blocked.length > 0 && <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{x.audienceDetail.blocked.map(b => <li key={b.reason}>{b.reason}: {n(b.count)}</li>)}</ul>}
                </div>}
              </section>
            </div>
            <div>
              <section className="card"><h3>Approval</h3>
                <p style={{ marginTop: 0 }}><Pill cls={APPROVAL_PILL[ml.approvalStatus] ?? ''}>{ml.approvalStatus}</Pill> {x.needsLicensee && <span className="muted">Needs a reviewer and a lawyer.</span>}{!x.needsLicensee && <span className="muted">Needs a reviewer other than the author.</span>}</p>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {canSubmit && <button className="btn primary" disabled={dirty || blocks.length > 0} onClick={() => setConfirm('submit')}>Send for review</button>}
                  {draft && ml.approvalStatus === 'In review' && (x.can.review || x.can.license) && <><button className="btn primary" onClick={() => setConfirm('approve')}>Approve{x.can.license && !x.can.review ? ' as lawyer' : ''}</button><button className="btn" onClick={() => setConfirm('request-changes')}>Ask for changes</button></>}
                  {draft && ['In review', 'Approved'].includes(ml.approvalStatus) && <button className="btn ghost" onClick={() => setConfirm('withdraw')}>Withdraw</button>}
                </div>
                {x.readiness && draft && approved && <p className="warnbox" style={{ marginTop: 8 }}>{x.readiness}</p>}
                {x.breaker?.tripped && !x.breaker.overriddenAt && <div className="warnbox" style={{ marginTop: 8 }}>{nameOf(brands.data?.brands, ml.brand)}’s spam complaints are {(x.breaker.rate * 100).toFixed(2)}% over the last 7 days ({x.breaker.complaints} of {n(x.breaker.sent)}), above 0.1%. A new mailing starts only with Jasmine’s approval. Check the list and the content first.
                  {x.breaker.canOverride && <div style={{ marginTop: 6 }}><button className="btn sm" onClick={() => setConfirm('override')}>Allow this mailing</button></div>}</div>}
                {x.breaker?.tripped && x.breaker.overriddenAt && <p className="muted" style={{ fontSize: 12 }}>Allowed by Jasmine despite high complaints, {fmtDateTime(x.breaker.overriddenAt)}.</p>}
                {x.approvals.length > 0 && <ul className="alist" style={{ marginTop: 10 }}>{x.approvals.map(a => <li key={a.id}><div className="grow"><div><strong>{ACTION_TEXT[a.action] ?? a.action}</strong> by {a.actorName}{a.role && a.role !== 'author' && ` (${a.role.replace('+', ' and ')})`}</div>{a.comment && <div className="d">“{a.comment}”</div>}<div className="muted" style={{ fontSize: 12 }}>{fmtDateTime(a.at)}</div></div></li>)}</ul>}
                <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>Any edit after approval sends it back for review: what is approved is exactly what is sent.</p>
              </section>
              <section className="card"><h3>Before sending</h3>
                {!checks.length ? <p className="muted" style={{ margin: 0 }}>No problems found.</p> : (
                  <ul className="alist">{[...blocks, ...warns].map((c, i) => <li key={i}><span className="dot" style={{ background: c.level === 'block' ? 'var(--bad)' : 'var(--warn)' }} /><div className="grow"><div className="d" style={{ color: 'inherit' }}>{c.level === 'block' && <strong>Must fix: </strong>}{c.text}</div></div></li>)}</ul>
                )}
                <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>Every email gets a plain-text version, the legal name, postal address and contact line, a visible unsubscribe link, a preferences link and one-click unsubscribe headers.</p>
              </section>
              <section className="card"><h3>Preview <span className="muted" style={{ fontWeight: 400, fontSize: 12 }}>as {SAMPLE.firstName} {SAMPLE.lastName}</span></h3>
                {preview && <><div className="muted" style={{ fontSize: 12.5, marginBottom: 6 }}><strong>{preview.subject || '(no subject)'}</strong> — {form.preheader}</div>
                  <iframe title="Email preview" sandbox="" srcDoc={preview.html} style={{ width: '100%', height: 560, border: '1px solid var(--line)', borderRadius: 8, background: '#fff' }} /></>}
              </section>
            </div>
          </div>
          {!draft && ml.status !== 'Scheduled' && <ReportView key={ml.rev} id={ml.id} />}
          {x.problems.length > 0 && <section className="card"><h3>Not delivered</h3>
            <DataTable rows={x.problems} rowKey={p => p.email} empty="" columns={[{ label: 'Email', render: p => p.email }, { label: 'What happened', render: p => p.bounced ? <Pill cls="bad">Bounced</Pill> : p.complained ? <Pill cls="bad">Spam report</Pill> : <Status s="Error" /> }, { label: 'Detail', render: p => p.error || '—' }]} />
          </section>}
          {confirm === 'send' && <Confirm title="Send now" label={`Send to ${n(x.audience)}`} onClose={() => setConfirm('')} onConfirm={() => act('send')}
            text={`This emails ${n(x.audience)} people on the ${brandName} list, starting within a minute${x.audienceDetail && x.audienceDetail.matched > x.audienceDetail.eligible ? ` (${n(x.audienceDetail.matched - x.audienceDetail.eligible)} others in the audience can’t be emailed and are skipped)` : ''}. Each address is checked again just before its message goes out. It can be paused, but sent messages can’t be recalled.`} />}
          {confirm === 'schedule' && <FormModal title="Schedule" size="narrow" submitLabel="Schedule" onClose={() => setConfirm('')} initial={{ when }} fields={[{ k: 'when', l: 'Send at (your time)', t: 'datetime', req: true }]}
            intro={<p style={{ marginTop: 0 }}>Tuesday to Thursday mornings usually get the best response. Who can be emailed is worked out again when sending starts.</p>}
            onSubmit={async v => { setWhen(v.when); await act('send', { scheduledAt: new Date(v.when).toISOString() }); }} />}
          {confirm === 'submit' && <FormModal title="Send for review" size="narrow" submitLabel="Send for review" onClose={() => setConfirm('')} fields={[{ k: 'comment', l: 'Note for the reviewer', t: 'textarea', rows: 3 }]}
            onSubmit={async v => act('submit', { comment: v.comment ?? '' })} />}
          {confirm === 'approve' && <FormModal title={x.can.license && !x.can.review ? 'Approve as lawyer' : 'Approve'} size="narrow" submitLabel="Approve" onClose={() => setConfirm('')}
            intro={x.can.license ? <p style={{ marginTop: 0 }}>As the lawyer, you confirm this mailing meets the Law Society’s marketing rules: truthful, not misleading, and no improper claims of specialization.</p> : undefined}
            fields={[{ k: 'comment', l: 'Comment (optional)', t: 'textarea', rows: 3 }]} onSubmit={async v => act('approve', { comment: v.comment ?? '' })} />}
          {confirm === 'request-changes' && <FormModal title="Ask for changes" size="narrow" submitLabel="Send back" onClose={() => setConfirm('')} fields={[{ k: 'comment', l: 'What needs to change', t: 'textarea', rows: 4, req: true }]}
            onSubmit={async v => act('request-changes', { comment: v.comment })} />}
          {confirm === 'override' && <FormModal title="Allow despite complaints" size="narrow" submitLabel="Allow" onClose={() => setConfirm('')} fields={[{ k: 'reason', l: 'Why it is safe to send', t: 'textarea', rows: 3, req: true }]}
            onSubmit={async v => { await api.post(`/api/email/mailings/${id}/breaker-override`, { rev: ml.rev, reason: v.reason }); toast('Allowed.'); d.reload(); }} />}
          {confirm === 'withdraw' && <Confirm title="Withdraw" label="Withdraw" text="It goes back to a draft that needs reviewing again." onClose={() => setConfirm('')} onConfirm={() => act('withdraw')} />}
          {confirm === 'pause' && <Confirm title="Pause sending" label="Pause" text="Nothing more goes out until you resume." onClose={() => setConfirm('')} onConfirm={() => act('pause')} />}
          {confirm === 'resume' && <Confirm title="Resume sending" label="Resume" text={ml.pauseReason.startsWith('Paused automatically') ? 'This mailing was paused because of bounces or spam reports. Resume only after checking the list.' : 'Sending continues within a minute.'} onClose={() => setConfirm('')} onConfirm={() => act('resume')} />}
          {confirm === 'cancel' && <Confirm title={ml.status === 'Scheduled' ? 'Unschedule' : 'Cancel the rest'} label={ml.status === 'Scheduled' ? 'Unschedule' : 'Cancel'} onClose={() => setConfirm('')} onConfirm={() => act('cancel')}
            text={ml.status === 'Scheduled' ? 'It goes back to a draft you can edit. Editing it means approving it again.' : 'Messages not sent yet are dropped. This can’t be undone.'} />}
        </>
      );
    }}</Loaded>
  );
}
