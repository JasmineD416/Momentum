import { useState, type ReactNode } from 'react';
import { api } from '../api';
import { fmtDateTime } from '../format';
import { go as navigate, href } from '../router';
import { isAdmin, memberOptions, useSession } from '../session';
import { Confirm, DataTable, DefList, Empty, FormModal, Loaded, Modal, PageHead, Pill, Status, copyText, useLoad, useToast } from '../ui';
import { EmailNav } from './Email';
import { useFields } from './EmailMore';
import { n, nameOf, useBrands, type BrandInfo } from './emailShared';

/* ---------------- Types ---------------- */
type Trigger =
  | { type: 'subscribed' } | { type: 'tag_added'; tag: string } | { type: 'form_submitted'; formId: string }
  | { type: 'clicked'; mailingId: string } | { type: 'date_field'; field: string; offsetDays: number };
type Step =
  | { type: 'wait'; days: number } | { type: 'send'; templateId: string; subject: string; preheader: string; templateVersion?: number }
  | { type: 'branch'; if: 'clicked' | 'not_clicked'; else: 'end' | number } | { type: 'tag'; action: 'add' | 'remove'; tag: string }
  | { type: 'task'; title: string; assigneeId: string | null; dueDays: number };
type Automation = { number?: number | null;
  id: string; brand: string; name: string; trigger: Trigger; steps: Step[]; relevance: string[]; status: string; approvalStatus: string; approvedRev: number | null; contentRev: number;
  pauseReason: string; activatedAt: string | null; updatedAt: string; rev: number; createdByName?: string; editedByName?: string;
};
type Row = Automation & { activeRuns: number; totalRuns: number; sent: number; clicked: number };
type Detail = {
  automation: Automation; frequencyDays: number; counts: Record<string, number>;
  approvals: { id: string; action: string; role: string; comment: string; at: string; actorName: string; rev: number }[];
  runs: { id: string; email: string; step: number; status: string; outcome: string; cycle: string; nextAt: string | null; startedAt: string; endedAt: string | null }[];
  emails: { id: string; rev: number; step: number; name: string; status: string; pauseReason: string; sentCount: number; deliveredCount: number; clickCount: number; unsubscribeCount: number; bounceCount: number; complaintCount: number; skipped: number }[];
  can: { review: boolean; license: boolean; run: boolean; needsLicensee: boolean };
};
type Template = { id: string; brand: string | null; name: string; status: string; version: number };
type Opts = { templates: Template[]; forms: { id: string; name: string; brand: string }[]; mailings: { id: string; name: string; brand: string }[] };

const useOpts = () => useLoad(async (): Promise<Opts> => {
  const [t, f, m] = await Promise.all([
    api.get<{ templates: Template[] }>('/api/email/templates'), api.get<{ forms: { id: string; name: string; brand: string }[] }>('/api/email/forms'),
    api.get<{ mailings: { id: string; name: string; brand: string; status: string }[] }>('/api/email/mailings'),
  ]);
  return { templates: t.templates, forms: f.forms, mailings: m.mailings.filter(x => x.status === 'Sent' || x.status === 'Sending') };
}, []);

const days = (d: number) => `${d} day${d === 1 ? '' : 's'}`;
function triggerText(t: Trigger, o?: Opts, fields?: { key: string; label: string }[]) {
  switch (t.type) {
    case 'subscribed': return 'Someone joins the list';
    case 'tag_added': return `Someone is tagged “${t.tag}”`;
    case 'form_submitted': return `Someone confirms the sign-up form “${o?.forms.find(f => f.id === t.formId)?.name ?? 'form'}”`;
    case 'clicked': return t.mailingId ? `Someone clicks a link in “${o?.mailings.find(m => m.id === t.mailingId)?.name ?? 'a mailing'}”` : 'Someone clicks a link in any mailing';
    case 'date_field': {
      const f = fields?.find(x => x.key === t.field)?.label ?? t.field;
      return t.offsetDays === 0 ? `On their ${f}` : `${days(Math.abs(t.offsetDays))} ${t.offsetDays < 0 ? 'before' : 'after'} their ${f}`;
    }
  }
}
function stepText(s: Step, o?: Opts, members?: { id: string; name: string }[]) {
  switch (s.type) {
    case 'wait': return `Wait ${days(s.days)}`;
    case 'send': return `Send “${s.subject}” (template: ${o?.templates.find(t => t.id === s.templateId)?.name ?? 'template'}${s.templateVersion ? `, version ${s.templateVersion}` : ''})`;
    case 'branch': return `If they ${s.if === 'clicked' ? 'clicked' : 'didn’t click'} an email from this automation, go on; otherwise ${s.else === 'end' ? 'stop here' : `go to step ${s.else + 1}`}`;
    case 'tag': return `${s.action === 'add' ? 'Add' : 'Remove'} the tag “${s.tag}”`;
    case 'task': return `Make a Command Centre task “${s.title}”${s.assigneeId ? ` for ${members?.find(m => m.id === s.assigneeId)?.name ?? 'someone'}` : ''}, due in ${days(s.dueDays)}`;
  }
}

/* ---------------- List ---------------- */
export function EmailAutomations() {
  const brands = useBrands();
  const list = useLoad(() => api.get<{ automations: Row[] }>('/api/email/automations'), []);
  const [creating, setCreating] = useState(false);
  const bs = brands.data?.brands ?? [];
  return (
    <>
      <PageHead title="Automations" crumb={<a href={href('email')}>Email lists</a>} actions={<button className="btn primary" onClick={() => setCreating(true)} disabled={!bs.length}>New automation</button>}
        sub="Welcome series, follow-ups and reminders that run by themselves. Every email still goes through the consent checks, the daily limit and the frequency cap, and each automation is approved like a mailing." />
      <EmailNav active="email-automations" />
      <Loaded state={list}>{x => (
        <DataTable rows={x.automations} rowKey={a => a.id} no={a => a.number} empty="No automations yet."
          columns={[
            { label: 'Automation', render: a => <><a href={href(`email-automation/${a.id}`)}><strong>{a.name}</strong></a><div className="muted">{nameOf(bs, a.brand)} · {triggerText(a.trigger)}</div></> },
            { label: 'Status', render: a => <><Status s={a.status} />{a.status !== 'Active' && <div className="muted">{a.approvalStatus}</div>}{a.pauseReason && a.status === 'Paused' && <div className="muted" style={{ fontSize: 12 }}>{a.pauseReason}</div>}</> },
            { label: 'In progress', num: true, render: a => n(a.activeRuns) }, { label: 'Started', num: true, render: a => n(a.totalRuns) },
            { label: 'Emails sent', num: true, render: a => n(a.sent) }, { label: 'Clicked', num: true, render: a => n(a.clicked) },
          ]} />
      )}</Loaded>
      {creating && <AutomationEditor brands={bs} onClose={() => setCreating(false)} onSaved={id => navigate(`email-automation/${id}`)} />}
    </>
  );
}

/* ---------------- Editor ---------------- */
const TRIGGERS: [Trigger['type'], string][] = [['subscribed', 'Someone joins the list'], ['tag_added', 'A tag is added'], ['form_submitted', 'A sign-up form is confirmed'], ['clicked', 'Someone clicks a link in a mailing'], ['date_field', 'A date in a custom field']];
const blankStep = (type: Step['type'], templates: Template[]): Step => {
  switch (type) {
    case 'wait': return { type, days: 3 };
    case 'send': return { type, templateId: templates[0]?.id ?? '', subject: '', preheader: '' };
    case 'branch': return { type, if: 'clicked', else: 'end' };
    case 'tag': return { type, action: 'add', tag: '' };
    case 'task': return { type, title: 'Follow up', assigneeId: null, dueDays: 2 };
  }
};

function AutomationEditor({ a, brands, onClose, onSaved }: { a?: Automation; brands: BrandInfo[]; onClose: () => void; onSaved: (id: string) => void }) {
  const toast = useToast();
  const { members } = useSession();
  const opts = useOpts();
  const [brand, setBrand] = useState(a?.brand ?? brands[0]?.id ?? '');
  const fields = useFields(brand);
  const [name, setName] = useState(a?.name ?? ''), [trigger, setTrigger] = useState<Trigger>(a?.trigger ?? { type: 'subscribed' });
  const [steps, setSteps] = useState<Step[]>(a?.steps ?? []), [relevance, setRelevance] = useState((a?.relevance ?? []).join(', '));
  const [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const o = opts.data;
  const templates = (o?.templates ?? []).filter(t => !t.brand || t.brand === brand);
  const dateFields = (fields.data?.fields ?? []).filter(f => f.type === 'date');
  const set = (i: number, p: Partial<Step>) => setSteps(s => s.map((x, j) => (j === i ? ({ ...x, ...p } as Step) : x)));
  const move = (i: number, d: number) => setSteps(s => { const c = [...s]; const [x] = c.splice(i, 1); c.splice(i + d, 0, x); return c; });
  const save = async () => {
    setBusy(true); setErr('');
    try {
      const payload = { name, trigger, steps, relevance: relevance.split(',').map(r => r.trim()).filter(Boolean) };
      if (a) { await api.put(`/api/email/automations/${a.id}`, { ...payload, rev: a.rev }); toast('Saved. Send it for review again before switching it on.'); onSaved(a.id); }
      else { const r = await api.post<{ id: string }>('/api/email/automations', { ...payload, brand }); toast('Automation saved as a draft.'); onSaved(r.id); }
      onClose();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  // Days between each email and the one before it, compared with the brand's frequency cap.
  const freq = brands.find(b => b.id === brand)?.frequencyDays ?? 0;
  const waitTooShort = steps.some((st, i) => {
    if (st.type !== 'send') return false;
    const prev = steps.slice(0, i).map(x => x.type).lastIndexOf('send');
    return prev >= 0 && steps.slice(prev, i).reduce((d, x) => d + (x.type === 'wait' ? x.days : 0), 0) < freq;
  });
  return (
    <Modal title={a ? `Edit: ${a.name}` : 'New automation'} onClose={onClose}
      footer={<><button className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !name.trim() || !steps.length} onClick={save}>{busy ? 'Saving…' : 'Save draft'}</button></>}>
      <div className="fgrid">
        <div className="field"><label htmlFor="au-name">Name</label><input id="au-name" value={name} onChange={e => setName(e.target.value)} placeholder="Law Girl welcome series" /></div>
        <div className="field"><label htmlFor="au-brand">Brand</label><select id="au-brand" value={brand} disabled={!!a} onChange={e => setBrand(e.target.value)}>{brands.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>
      </div>
      <h4>When</h4>
      <div className="fgrid">
        <div className="field"><label htmlFor="au-trig">Start when</label>
          <select id="au-trig" value={trigger.type} onChange={e => {
            const t = e.target.value as Trigger['type'];
            setTrigger(t === 'tag_added' ? { type: t, tag: '' } : t === 'form_submitted' ? { type: t, formId: (o?.forms ?? []).find(f => f.brand === brand)?.id ?? '' } : t === 'clicked' ? { type: t, mailingId: '' } : t === 'date_field' ? { type: t, field: dateFields[0]?.key ?? '', offsetDays: -30 } : { type: t });
          }}>{TRIGGERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
        {trigger.type === 'tag_added' && <div className="field"><label htmlFor="au-tag">Tag</label><input id="au-tag" value={trigger.tag} onChange={e => setTrigger({ ...trigger, tag: e.target.value })} /></div>}
        {trigger.type === 'form_submitted' && <div className="field"><label htmlFor="au-form">Form</label><select id="au-form" value={trigger.formId} onChange={e => setTrigger({ ...trigger, formId: e.target.value })}>
          <option value="">Choose…</option>{(o?.forms ?? []).filter(f => f.brand === brand).map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select></div>}
        {trigger.type === 'clicked' && <div className="field"><label htmlFor="au-ml">Mailing</label><select id="au-ml" value={trigger.mailingId} onChange={e => setTrigger({ ...trigger, mailingId: e.target.value })}>
          <option value="">Any mailing of this brand</option>{(o?.mailings ?? []).filter(m => m.brand === brand).map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></div>}
        {trigger.type === 'date_field' && <>
          <div className="field"><label htmlFor="au-df">Date field</label><select id="au-df" value={trigger.field} onChange={e => setTrigger({ ...trigger, field: e.target.value })}>
            <option value="">Choose…</option>{dateFields.map(f => <option key={f.key} value={f.key}>{f.label}</option>)}</select>
            {!dateFields.length && <p className="help">Add a date field under Email lists › Custom fields first.</p>}</div>
          <div className="field"><label htmlFor="au-off">Days before (−) or after (+)</label><input id="au-off" type="number" min={-365} max={365} value={trigger.offsetDays} onChange={e => setTrigger({ ...trigger, offsetDays: Number(e.target.value) || 0 })} />
            <p className="help">−30 starts it 30 days before the date. It runs again each year the date comes round.</p></div>
        </>}
      </div>
      <p className="muted" style={{ fontSize: 12.5 }}>Only people this happens to after the automation is switched on are started, each person once (date automations: once per date). Anyone who unsubscribes, or whose consent ends, leaves at once.</p>
      <h4>Then</h4>
      {!steps.length && <Empty>Add the first step below.</Empty>}
      <ol className="steps" style={{ paddingLeft: 20 }}>{steps.map((s, i) => (
        <li key={i} style={{ marginBottom: 10 }}>
          <div className="fgrid" style={{ alignItems: 'end' }}>
            {s.type === 'wait' && <div className="field"><label htmlFor={`st-${i}`}>Wait (days)</label><input id={`st-${i}`} type="number" min={1} max={365} value={s.days} onChange={e => set(i, { days: Number(e.target.value) || 1 })} /></div>}
            {s.type === 'send' && <>
              <div className="field"><label htmlFor={`st-${i}`}>Email template</label><select id={`st-${i}`} value={s.templateId} onChange={e => set(i, { templateId: e.target.value })}>
                <option value="">Choose…</option>{templates.map(t => <option key={t.id} value={t.id}>{t.name}{t.status !== 'Approved' ? ' (not approved yet)' : ''}</option>)}</select></div>
              <div className="field"><label htmlFor={`sj-${i}`}>Subject</label><input id={`sj-${i}`} value={s.subject} maxLength={200} onChange={e => set(i, { subject: e.target.value })} placeholder="Welcome, {{first_name|friend}}" /></div>
              <div className="field"><label htmlFor={`ph-${i}`}>Preview text</label><input id={`ph-${i}`} value={s.preheader} maxLength={200} onChange={e => set(i, { preheader: e.target.value })} /></div>
            </>}
            {s.type === 'branch' && <>
              <div className="field"><label htmlFor={`st-${i}`}>Go on only if they</label><select id={`st-${i}`} value={s.if} onChange={e => set(i, { if: e.target.value as 'clicked' })}><option value="clicked">clicked an email from this automation</option><option value="not_clicked">didn’t click any yet</option></select></div>
              <div className="field"><label htmlFor={`el-${i}`}>Otherwise</label><select id={`el-${i}`} value={String(s.else)} onChange={e => set(i, { else: e.target.value === 'end' ? 'end' : Number(e.target.value) })}>
                <option value="end">Stop here</option>{steps.map((_, j) => j !== i && <option key={j} value={j}>Go to step {j + 1}</option>)}</select></div>
            </>}
            {s.type === 'tag' && <>
              <div className="field"><label htmlFor={`st-${i}`}>Tag</label><select id={`st-${i}`} value={s.action} onChange={e => set(i, { action: e.target.value as 'add' })}><option value="add">Add tag</option><option value="remove">Remove tag</option></select></div>
              <div className="field"><label htmlFor={`tg-${i}`}>Tag name</label><input id={`tg-${i}`} value={s.tag} maxLength={60} onChange={e => set(i, { tag: e.target.value })} /></div>
            </>}
            {s.type === 'task' && <>
              <div className="field"><label htmlFor={`st-${i}`}>Command Centre task</label><input id={`st-${i}`} value={s.title} maxLength={200} onChange={e => set(i, { title: e.target.value })} /></div>
              <div className="field"><label htmlFor={`as-${i}`}>For</label><select id={`as-${i}`} value={s.assigneeId ?? ''} onChange={e => set(i, { assigneeId: e.target.value || null })}>
                <option value="">Nobody yet</option>{memberOptions(members, 'marketing').map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
              <div className="field"><label htmlFor={`dd-${i}`}>Due in (days)</label><input id={`dd-${i}`} type="number" min={0} max={90} value={s.dueDays} onChange={e => set(i, { dueDays: Number(e.target.value) || 0 })} /></div>
            </>}
            <div className="acts-cell" style={{ paddingBottom: 6 }}>
              <button className="btn sm ghost" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
              <button className="btn sm ghost" aria-label="Move down" disabled={i === steps.length - 1} onClick={() => move(i, 1)}>↓</button>
              <button className="btn sm ghost" onClick={() => setSteps(x => x.filter((_, j) => j !== i))}>Remove</button>
            </div>
          </div>
        </li>
      ))}</ol>
      <div className="toolbar" style={{ gap: 6, flexWrap: 'wrap' }}>
        {(['send', 'wait', 'branch', 'tag', 'task'] as Step['type'][]).map(t => <button key={t} className="btn sm" disabled={steps.length >= 50} onClick={() => setSteps(s => [...s, blankStep(t, templates)])}>
          + {({ send: 'Email', wait: 'Wait', branch: 'If clicked', tag: 'Tag', task: 'Task' } as const)[t]}</button>)}
      </div>
      {waitTooShort && <p className="warnbox">Two emails are closer together than this brand’s frequency cap allows. The later one will wait (up to 14 days) until the person can be emailed again.</p>}
      <div className="field" style={{ marginTop: 10 }}><label htmlFor="au-rel">Relevant to (organization types or industries)</label><input id="au-rel" value={relevance} onChange={e => setRelevance(e.target.value)} placeholder="Law firm, Insurance broker" />
        <p className="help">Needed only to email people on published or disclosed business addresses: they get these emails only when this matches their organization type or industry.</p></div>
      {err && <p className="err" role="alert">{err}</p>}
    </Modal>
  );
}

/* ---------------- Detail ---------------- */
export function EmailAutomation({ id }: { id: string }) {
  const toast = useToast();
  const { members } = useSession();
  const brands = useBrands();
  const opts = useOpts();
  const d = useLoad(() => api.get<Detail>(`/api/email/automations/${id}`), [id]);
  const [editing, setEditing] = useState(false), [ask, setAsk] = useState<'' | 'submit' | 'approve' | 'changes' | 'withdraw' | 'activate' | 'pause' | 'archive'>(''), [stop, setStop] = useState<string | null>(null);
  return (
    <Loaded state={d}>{x => {
      const a = x.automation, approved = a.approvalStatus === 'Approved' && a.approvedRev === a.contentRev;
      const fields = <FieldsLabel brand={a.brand}>{f => triggerText(a.trigger, opts.data, f)}</FieldsLabel>;
      const act = async (path: string, body: Record<string, unknown>, msg: string) => { await api.post(`/api/email/automations/${id}/${path}`, { rev: a.rev, ...body }); toast(msg); d.reload(); };
      return (
        <>
          <PageHead title={a.name} crumb={<a href={href('email-automations')}>Automations</a>}
            sub={<>{nameOf(brands.data?.brands, a.brand)} · <Status s={a.status} /> · {a.approvalStatus}{a.status === 'Paused' && a.pauseReason ? ` · ${a.pauseReason}` : ''}</>}
            actions={<div className="acts-cell">
              {a.status !== 'Active' && a.status !== 'Archived' && <button className="btn" onClick={() => setEditing(true)}>Edit</button>}
              {['Not submitted', 'Changes requested'].includes(a.approvalStatus) && a.status !== 'Archived' && <button className="btn" onClick={() => setAsk('submit')}>Send for review</button>}
              {a.approvalStatus === 'In review' && (x.can.review || x.can.license) && <><button className="btn primary" onClick={() => setAsk('approve')}>Approve</button><button className="btn" onClick={() => setAsk('changes')}>Ask for changes</button></>}
              {['In review', 'Approved'].includes(a.approvalStatus) && a.status !== 'Active' && <button className="btn ghost" onClick={() => setAsk('withdraw')}>Withdraw</button>}
              {x.can.run && a.status !== 'Active' && a.status !== 'Archived' && approved && <button className="btn primary" onClick={() => setAsk('activate')}>Switch on</button>}
              {x.can.run && a.status === 'Active' && <button className="btn" onClick={() => setAsk('pause')}>Pause</button>}
              {x.can.run && (a.status === 'Draft' || a.status === 'Paused') && <button className="btn ghost" onClick={() => setAsk('archive')}>Archive</button>}
            </div>} />
          <EmailNav active="email-automations" />
          {a.approvalStatus === 'In review' && x.can.needsLicensee && <p className="muted">This brand’s automations also need a lawyer’s approval.</p>}
          <div className="grid2">
            <section className="card"><h3>How it runs</h3>
              <p><b>Starts when:</b> {fields}</p>
              <ol>{a.steps.map((s, i) => <li key={i}>{stepText(s, opts.data, members)}</li>)}</ol>
              {a.relevance.length > 0 && <p className="muted">Relevant to: {a.relevance.join(', ')}</p>}
              {a.activatedAt && <p className="muted" style={{ fontSize: 12 }}>Switched on {fmtDateTime(a.activatedAt)}. People who met the trigger before then aren’t started.</p>}
            </section>
            <section className="card"><h3>People</h3>
              <DefList items={[['In progress', n(x.counts.Active ?? 0)], ['Finished', n(x.counts.Completed ?? 0)], ['Left (unsubscribed or consent ended)', n(x.counts.Left ?? 0)], ['Stopped', n(x.counts.Stopped ?? 0)]]} />
            </section>
          </div>
          <section className="card"><h3>Emails</h3>
            <DataTable rows={x.emails} rowKey={e => e.id} empty="No emails sent yet."
              columns={[
                { label: 'Email', render: e => <><a href={href(`mailing/${e.id}`)}>{e.name}</a>{e.status === 'Paused' && <div className="muted" style={{ fontSize: 12 }}>{e.pauseReason}</div>}</> },
                { label: 'Sent', num: true, render: e => n(e.sentCount) }, { label: 'Delivered', num: true, render: e => n(e.deliveredCount) }, { label: 'Clicked', num: true, render: e => n(e.clickCount) },
                { label: 'Held back or blocked', num: true, render: e => n(e.skipped) }, { label: 'Unsubscribed', num: true, render: e => n(e.unsubscribeCount) }, { label: 'Bounced', num: true, render: e => n(e.bounceCount) }, { label: 'Spam', num: true, render: e => n(e.complaintCount) },
              ]} />
          </section>
          <section className="card"><h3>Recent people</h3>
            <DataTable rows={x.runs} rowKey={r => r.id} empty="Nobody has started yet." search={{ placeholder: 'Find an email address', text: r => r.email }}
              columns={[
                { label: 'Contact', render: r => <>{r.email}{r.cycle && <div className="muted">Date {r.cycle}</div>}</> },
                { label: 'Status', render: r => <><Status s={r.status === 'Active' ? 'In progress' : r.status} />{r.outcome && <div className="muted" style={{ fontSize: 12 }}>{r.outcome}</div>}</> },
                { label: 'Step', num: true, render: r => (r.status === 'Active' ? Math.min(r.step + 1, a.steps.length) : '—') },
                { label: 'Started', render: r => fmtDateTime(r.startedAt) }, { label: 'Next', render: r => (r.status === 'Active' && r.nextAt ? fmtDateTime(r.nextAt) : '—') },
                { label: '', render: r => r.status === 'Active' ? <button className="btn sm ghost" onClick={() => setStop(r.id)}>Stop</button> : null },
              ]} />
          </section>
          <section className="card"><h3>Approvals</h3>
            <DataTable rows={x.approvals} rowKey={r => r.id} empty="Not sent for review yet."
              columns={[{ label: 'When', render: r => fmtDateTime(r.at) }, { label: 'Who', render: r => `${r.actorName}${r.role && r.role !== 'author' ? ` (${r.role.replace('+', ' and ')})` : ''}` },
                { label: 'What', render: r => ({ submitted: 'Sent for review', approved: 'Approved', changes_requested: 'Asked for changes', withdrawn: 'Withdrawn' } as Record<string, string>)[r.action] ?? r.action },
                { label: 'Version', num: true, render: r => r.rev }, { label: 'Comment', render: r => r.comment }]} />
          </section>
          {editing && <AutomationEditor a={a} brands={brands.data?.brands ?? []} onClose={() => setEditing(false)} onSaved={() => d.reload()} />}
          {(ask === 'submit' || ask === 'approve' || ask === 'withdraw' || ask === 'changes') && <FormModal title={{ submit: 'Send for review', approve: 'Approve automation', withdraw: 'Withdraw from review', changes: 'Ask for changes' }[ask]} size="narrow"
            submitLabel={{ submit: 'Send', approve: 'Approve', withdraw: 'Withdraw', changes: 'Send' }[ask]} onClose={() => setAsk('')}
            intro={ask === 'approve' ? <p>You’re approving every step, the emails’ subjects and the template versions they use now. Any later change needs approving again.</p> : ask === 'submit' ? <p>Every email’s template must be approved first. Someone other than you reviews it.</p> : undefined}
            fields={[{ k: 'comment', l: ask === 'changes' ? 'What needs to change' : 'Comment (optional)', t: 'textarea', rows: 3, req: ask === 'changes' }]}
            onSubmit={async v => {
              if (ask === 'approve') { const r = await api.post<{ approved: boolean; waitingFor: string }>(`/api/email/automations/${id}/approve`, { rev: a.rev, comment: v.comment ?? '' }); toast(r.approved ? 'Approved.' : `Approved. Still waiting for ${r.waitingFor}.`); d.reload(); }
              else await act(ask === 'changes' ? 'request-changes' : ask, { comment: v.comment ?? '' }, ask === 'submit' ? 'Sent for review.' : ask === 'changes' ? 'Sent back for changes.' : 'Withdrawn.');
            }} />}
          {ask === 'activate' && <Confirm title="Switch on this automation?" label="Switch on" onClose={() => setAsk('')}
            text={<>From now on, everyone who meets the trigger starts it. Each email is still checked for consent, the daily limit and the frequency cap when it’s sent.</>}
            onConfirm={() => act('activate', {}, 'Switched on.')} />}
          {ask === 'pause' && <Confirm title="Pause this automation?" label="Pause" onClose={() => setAsk('')}
            text={<>Nobody new starts, and people part-way through wait, including emails already queued. Switching it back on carries on from where they are.</>} onConfirm={() => act('pause', {}, 'Paused.')} />}
          {ask === 'archive' && <Confirm title="Archive this automation?" label="Archive" onClose={() => setAsk('')}
            text={<>Everyone still part-way through is stopped and their queued emails aren’t sent. Its reports are kept.</>} onConfirm={() => act('archive', {}, 'Archived.')} />}
          {stop && <Confirm title="Stop this person?" label="Stop" onClose={() => setStop(null)} text="They get no more emails or steps from this automation." onConfirm={async () => { await api.post(`/api/email/automations/${id}/runs/${stop}/stop`, {}); toast('Stopped.'); d.reload(); }} />}
        </>
      );
    }}</Loaded>
  );
}
function FieldsLabel({ brand, children }: { brand: string; children: (f: { key: string; label: string }[]) => string }) {
  const f = useFields(brand);
  return <>{children(f.data?.fields ?? [])}</>;
}

/* ---------------- Replies ---------------- */
type Reply = { number?: number | null;
  id: string; brand: string; fromEmail: string; fromName: string; subject: string; body: string; kind: string; status: string; source: string; receivedAt: string;
  subscriberId: string | null; mailingId: string | null; mailingName: string | null; listStatus: string | null; pncId: string | null; mkContactId: string | null; handledByName: string | null; handledAt: string | null;
};
export function EmailReplies() {
  const toast = useToast();
  const { me } = useSession();
  const brands = useBrands();
  const [brand, setBrand] = useState(''), [status, setStatus] = useState<'New' | 'Handled'>('New'), [open, setOpen] = useState<Reply | null>(null), [logging, setLogging] = useState(false), [links, setLinks] = useState(false);
  const list = useLoad(() => api.get<{ replies: Reply[]; counts: Record<string, number>; canPnc: boolean }>(`/api/email/replies?status=${status}${brand ? `&brand=${brand}` : ''}`), [brand, status]);
  const bs = brands.data?.brands ?? [];
  const act = async (r: Reply, path: string, msg: string) => { await api.post(`/api/email/replies/${r.id}/${path}`, {}); toast(msg); setOpen(null); list.reload(); };
  return (
    <>
      <PageHead title="Replies" crumb={<a href={href('email')}>Email lists</a>}
        sub="Replies to your mailings, matched to the contact and the mailing they answered. A PNC or marketing contact is made only when you click for it."
        actions={<div className="acts-cell"><button className="btn" onClick={() => setLogging(true)} disabled={!bs.length}>Log a reply</button>{isAdmin(me) && <button className="btn ghost" onClick={() => setLinks(true)}>Reply forwarding</button>}</div>} />
      <EmailNav active="email-replies" />
      <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
        <select aria-label="Brand" value={brand} onChange={e => setBrand(e.target.value)}><option value="">All my brands</option>{bs.map(b => <option key={b.id} value={b.id}>{b.name}{list.data?.counts[b.id] ? ` (${list.data.counts[b.id]})` : ''}</option>)}</select>
        {(['New', 'Handled'] as const).map(s => <button key={s} className={`btn sm${s === status ? ' primary' : ' ghost'}`} onClick={() => setStatus(s)}>{s === 'New' ? 'To handle' : 'Handled'}</button>)}
      </div>
      <Loaded state={list}>{x => (
        <DataTable rows={x.replies} rowKey={r => r.id} no={r => r.number} empty={status === 'New' ? 'Nothing to handle.' : 'None yet.'} search={{ placeholder: 'Find a reply', text: r => `${r.fromEmail} ${r.fromName} ${r.subject}` }}
          columns={[
            { label: 'From', render: r => <><button className="linkbtn" onClick={() => setOpen(r)}><strong>{r.fromName || r.fromEmail}</strong></button>{r.fromName && <div className="muted">{r.fromEmail}</div>}</> },
            { label: 'Subject', render: r => <>{r.subject || <span className="muted">(no subject)</span>}<div className="muted" style={{ fontSize: 12 }}>{r.body.slice(0, 120)}</div></> },
            { label: 'Brand', render: r => <>{nameOf(bs, r.brand)}{r.mailingName && <div className="muted" style={{ fontSize: 12 }}>to {r.mailingName}</div>}</> },
            { label: 'Kind', render: r => r.kind === 'Reply' ? 'Reply' : <Pill cls={r.kind === 'Unsubscribe request' ? 'warn' : ''}>{r.kind}</Pill> },
            { label: 'Received', render: r => fmtDateTime(r.receivedAt) },
          ]} />
      )}</Loaded>
      {open && <Modal title={open.subject || 'Reply'} onClose={() => setOpen(null)}
        footer={<>
          {open.status === 'New' ? <button className="btn" onClick={() => act(open, 'handled', 'Marked handled.')}>Mark handled</button> : <button className="btn ghost" onClick={() => act(open, 'reopen', 'Moved back to handle.')}>Move back to handle</button>}
          {open.subscriberId && open.listStatus === 'Subscribed' && <button className="btn" onClick={() => act(open, 'unsubscribe', 'Unsubscribed from this brand.')}>Unsubscribe them</button>}
          {open.brand === 'jdco' && list.data?.canPnc && !open.pncId && <button className="btn primary" onClick={async () => { const r = await api.post<{ id: string }>(`/api/email/replies/${open.id}/pnc`, {}); toast('PNC added.'); navigate(`pnc/${r.id}`); }}>Create PNC</button>}
          {!open.mkContactId && <button className="btn" onClick={() => act(open, 'contact', 'Marketing contact added with a follow-up for tomorrow.')}>Create marketing contact</button>}
        </>}>
        <DefList items={[
          ['From', `${open.fromName ? `${open.fromName} · ` : ''}${open.fromEmail}`], ['Brand', nameOf(bs, open.brand)], ['Received', fmtDateTime(open.receivedAt)],
          ['Replying to', open.mailingId ? <a href={href(`mailing/${open.mailingId}`)}>{open.mailingName}</a> : 'Not matched to a mailing'],
          ['On the list', open.listStatus ?? 'Not on this brand’s list'],
          ...(open.pncId ? [['PNC', <a href={href(`pnc/${open.pncId}`)}>Open the PNC</a>] as [string, ReactNode]] : []),
          ...(open.mkContactId ? [['Marketing contact', 'Linked'] as [string, ReactNode]] : []),
          ...(open.handledAt ? [['Handled', `${open.handledByName ?? ''} · ${fmtDateTime(open.handledAt)}`] as [string, ReactNode]] : []),
        ]} />
        {open.kind === 'Unsubscribe request' && open.listStatus === 'Subscribed' && <p className="warnbox">They seem to be asking to unsubscribe. CASL requires it within 10 business days: use “Unsubscribe them”.</p>}
        <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', background: 'var(--bg2, #f6f5f8)', padding: 10, borderRadius: 6, maxHeight: 360, overflow: 'auto' }}>{open.body}</pre>
      </Modal>}
      {logging && <FormModal title="Log a reply" onClose={() => setLogging(false)} submitLabel="Add"
        note="For a reply that reached someone’s own inbox. Paste only the message, not the earlier emails below it."
        initial={{ brand: brand || bs[0]?.id }}
        fields={[{ k: 'brand', l: 'Brand', t: 'select', blank: false, o: bs.map(b => [b.id, b.name] as [string, string]) }, { k: 'from', l: 'Their email', t: 'email', req: true }, { k: 'fromName', l: 'Their name' },
          { k: 'subject', l: 'Subject' }, { k: 'body', l: 'Message', t: 'textarea', rows: 6, req: true, full: true }]}
        onSubmit={async v => { await api.post('/api/email/replies', { brand: v.brand, from: v.from, fromName: v.fromName ?? '', subject: v.subject ?? '', body: v.body }); toast('Reply added.'); list.reload(); }} />}
      {links && <ReplyLinks onClose={() => setLinks(false)} />}
    </>
  );
}

type ReplyLink = { id: string; name: string; active: boolean; uses: number; lastUsedAt: string | null; createdAt: string; createdByName: string | null };
function ReplyLinks({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const d = useLoad(() => api.get<{ links: ReplyLink[] }>('/api/email/reply-links'), []);
  const [creating, setCreating] = useState(false), [made, setMade] = useState<string | null>(null), [off, setOff] = useState<ReplyLink | null>(null);
  return (
    <Modal title="Reply forwarding" onClose={onClose}>
      <p>Each brand’s reply-to mailbox forwards a copy of every message to this link (for example a Microsoft 365 or Gmail forwarding rule through Zapier or Power Automate, or a Mailgun route). Momentum matches each message to the brand by the address it was sent to, so one link can serve every brand.</p>
      <p className="muted">The forwarder posts JSON or a form with: from, to (or recipient), subject, text (or body-plain) and message-id.</p>
      {made && <div className="card" role="status">
        <p><b>Copy this link now.</b> Momentum keeps only a fingerprint of it, so it can’t be shown again. Anyone with it can add replies, so keep it out of email and shared documents.</p>
        <p><code style={{ wordBreak: 'break-all' }}>{made}</code></p><button className="btn sm" onClick={() => copyText(made, toast)}>Copy link</button>
      </div>}
      <Loaded state={d}>{x => (
        <DataTable rows={x.links} rowKey={l => l.id} empty="No links yet."
          columns={[{ label: 'Name', render: l => l.name }, { label: 'Status', render: l => l.active ? <Pill cls="ok">On</Pill> : <Pill>Off</Pill> },
            { label: 'Messages', num: true, render: l => <>{l.uses}<div className="muted">{l.lastUsedAt ? `last ${fmtDateTime(l.lastUsedAt)}` : 'none yet'}</div></> },
            { label: '', render: l => l.active ? <button className="btn sm ghost" onClick={() => setOff(l)}>Switch off</button> : null }]} />
      )}</Loaded>
      <div className="form-actions"><button className="btn primary" onClick={() => setCreating(true)}>New link</button></div>
      {creating && <FormModal title="New reply link" size="narrow" submitLabel="Create link" initial={{ name: 'Reply mailboxes' }} fields={[{ k: 'name', l: 'Name', req: true }]} onClose={() => setCreating(false)}
        onSubmit={async v => { const r = await api.post<{ url: string }>('/api/email/reply-links', { name: v.name }); setMade(r.url); d.reload(); }} />}
      {off && <Confirm title="Switch off this link?" label="Switch off" onClose={() => setOff(null)} text={<>Replies sent to <b>{off.name}</b> stop being filed.</>}
        onConfirm={async () => { await api.post(`/api/email/reply-links/${off.id}/revoke`, {}); toast('Link switched off.'); d.reload(); }} />}
    </Modal>
  );
}

