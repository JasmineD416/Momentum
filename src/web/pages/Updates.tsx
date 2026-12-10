import { useEffect, useRef, useState } from 'react';
import { REPORT_FIELDS } from '../../shared/constants';
import { api } from '../api';
import { businessToday, fmtDate, fmtDateTime } from '../format';
import { href } from '../router';
import { hasDiv, isAdmin, useSession } from '../session';
import { Empty, FormModal, Loaded, PageHead, Status, useLoad, useToast } from '../ui';
import { DeleteRecord } from '../DeleteRecord';

type FieldKey = (typeof REPORT_FIELDS)[number][0];
type Report = Record<FieldKey, string> & {
  id: string; memberId: string; kind: string; scope: string; periodStart: string; periodEnd: string; status: string; counters: Record<string, number>;
  submittedAt: string | null; reviewedBy: string | null; reviewedByName: string | null; reviewedAt: string | null; reviewNote: string; updatedAt: string; rev: number;
  comments: Comment[]; unread: number;
};
type Comment = { id: string; memberId: string; memberName: string; section: string; body: string; createdAt: string; mine: boolean };
const sectionLabel = (k: string) => REPORT_FIELDS.find(([f]) => f === k)?.[1] ?? '';

/**
 * Feedback and replies on one update. Reviewers write feedback or answer a part of it (often "Decisions needed from Jasmine");
 * the author replies. Opening the conversation marks it read.
 */
function Conversation({ r, section, setSection, onChange, author }: { r: Report; section: string; setSection: (s: string) => void; onChange: () => void; author: boolean }) {
  const toast = useToast();
  const [text, setText] = useState(''), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);
  const firstNew = r.comments.length - r.unread;
  useEffect(() => { if (r.unread) api.post(`/api/reports/${r.id}/read`).catch(() => undefined); }, [r.id, r.unread]);
  useEffect(() => { if (section) box.current?.focus(); }, [section]);
  const send = async () => {
    setBusy(true); setErr('');
    try { await api.post(`/api/reports/${r.id}/comments`, { body: text, section }); setText(''); setSection(''); toast(author ? 'Reply sent.' : 'Feedback sent.'); onChange(); }
    catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const remove = (c: Comment) => { if (confirm('Remove your comment?')) api.del(`/api/reports/${r.id}/comments/${c.id}`).then(() => { toast('Removed.'); onChange(); }).catch(e => toast(e.message)); };
  const filled = REPORT_FIELDS.filter(([k]) => r[k]);
  return (
    <div className="report-thread">
      <h4>Feedback and replies{r.comments.length > 0 && <span className="muted" style={{ fontWeight: 400 }}> ({r.comments.length}{r.unread ? `, ${r.unread} new` : ''})</span>}</h4>
      {r.comments.length > 0 && <ul className="report-comments">{r.comments.map((c, i) => (
        <li key={c.id} className={c.mine ? 'mine' : undefined}>
          <div className="muted" style={{ fontSize: 12 }}><b style={{ color: 'var(--ink)' }}>{c.mine ? 'You' : c.memberName}</b> · {fmtDateTime(c.createdAt)}{i >= firstNew && !c.mine && <> · <span className="pill new">New</span></>}
            {c.mine && <> · <button className="linkbtn" onClick={() => remove(c)}>Remove</button></>}</div>
          {c.section && <div className="report-quote">On “{sectionLabel(c.section)}”</div>}
          <div style={{ whiteSpace: 'pre-wrap' }}>{c.body}</div>
        </li>
      ))}</ul>}
      <div className="report-reply">
        <label className="sr" htmlFor={`about-${r.id}`}>About</label>
        <select id={`about-${r.id}`} value={section} onChange={e => setSection(e.target.value)}>
          <option value="">The whole update</option>{filled.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <label className="sr" htmlFor={`reply-${r.id}`}>{author ? 'Your reply' : 'Your feedback'}</label>
        <textarea id={`reply-${r.id}`} ref={box} rows={2} value={text} onChange={e => setText(e.target.value)}
          placeholder={author ? 'Reply or ask a follow-up question…' : section === 'decisions' ? 'Your answer or decision…' : 'Feedback, an answer or a question…'} />
        {err && <p className="err" role="alert">{err}</p>}
        <div><button className="btn sm primary" disabled={busy || !text.trim()} onClick={send}>{author ? 'Send reply' : 'Send feedback'}</button></div>
      </div>
    </div>
  );
}

/** A submitted update as a reviewer reads it: each part with an "Answer" link, then the conversation. */
function ReportBody({ r, onChange, author }: { r: Report; onChange: () => void; author: boolean }) {
  const [section, setSection] = useState('');
  return (
    <>
      {REPORT_FIELDS.map(([k, label]) => r[k] ? <div key={k} style={{ marginBottom: 8 }}>
        <div className="muted" style={{ fontSize: 12 }}>{label}{!author && <> · <button className="linkbtn" style={{ color: 'var(--violet)' }} onClick={() => setSection(k)}>{k === 'decisions' ? 'Answer' : 'Reply'}</button></>}</div>
        <div style={{ whiteSpace: 'pre-wrap' }}>{r[k]}</div></div> : null)}
      <Counters c={r.counters} />
      <Conversation r={r} section={section} setSection={setSection} onChange={onChange} author={author} />
    </>
  );
}
type Period = { start: string; end: string };
/** Today in New York, or the Friday before on a weekend, so the page opens on the latest working day. */
const latestWeekday = () => {
  const t = businessToday(), wd = new Date(`${t}T12:00:00Z`).getUTCDay();
  return wd === 6 || wd === 0 ? new Date(Date.parse(`${t}T12:00:00Z`) - (wd === 6 ? 1 : 2) * 86400000).toISOString().slice(0, 10) : t;
};
const periodLabel = (kind: string, p: Period) => (kind === 'daily' ? fmtDate(p.start) : `${fmtDate(p.start)} to ${fmtDate(p.end)}`);
const counterLabel = (k: string) => k.replace(/([A-Z])/g, ' $1').replace(/^./, s => s.toUpperCase());

function Counters({ c }: { c: Record<string, number> }) {
  const e = Object.entries(c);
  return e.length ? <div className="muted" style={{ fontSize: 12 }}>Snapshot when saved: {e.map(([k, n]) => `${counterLabel(k).toLowerCase()} ${n}`).join(' · ')}</div> : null;
}

function Picker({ kind, setKind, scope, setScope, date, setDate }: { kind: string; setKind: (k: string) => void; scope: string; setScope: (s: string) => void; date: string; setDate: (d: string) => void }) {
  const { me } = useSession();
  return (
    <div className="toolbar">
      <div className="tabs" style={{ margin: 0 }}>{['daily', 'weekly'].map(k => <button key={k} className={k === kind ? 'on' : ''} onClick={() => setKind(k)}>{k === 'daily' ? 'Daily' : 'Weekly'}</button>)}</div>
      {hasDiv(me, 'jdco') && <select aria-label="Report scope" value={scope} onChange={e => setScope(e.target.value)}><option value="general">General</option><option value="firm">JD&amp;Co Law Firm</option></select>}
      <input type="date" aria-label="Date" value={date} max={businessToday()} onChange={e => e.target.value && setDate(e.target.value)} />
    </div>
  );
}

function MyUpdate() {
  const toast = useToast();
  const [kind, setKind] = useState('daily'), [scope, setScope] = useState('general'), [date, setDate] = useState(latestWeekday());
  const d = useLoad(() => api.get<{ period: Period; report: Report | null }>(`/api/reports/mine?kind=${kind}&scope=${scope}&date=${date}`), [kind, scope, date]);
  const [vals, setVals] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false), [err, setErr] = useState('');
  useEffect(() => { const r = d.data?.report; setVals(Object.fromEntries(REPORT_FIELDS.map(([k]) => [k, r?.[k] ?? '']))); setErr(''); }, [d.data]);
  const save = async (submit: boolean) => {
    setBusy(true); setErr('');
    try {
      await api.put('/api/reports/mine', { kind, scope, date, ...vals, submit, rev: d.data?.report?.rev });
      toast(submit ? 'Update submitted.' : 'Draft saved. Only you can read it.'); d.reload();
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  return (
    <>
      <Picker {...{ kind, setKind, scope, setScope, date, setDate }} />
      <Loaded state={d}>{({ period, report: r }) => (
        <section className="card report-form">
          <h3>{kind === 'daily' ? 'Daily' : 'Weekly'} update · {periodLabel(kind, period)} {r ? <Status s={r.status} /> : <Status s="Not started" />}</h3>
          {r?.reviewedAt && <p className="infobox">Reviewed by {r.reviewedByName} on {fmtDateTime(r.reviewedAt)}{r.reviewNote ? `: “${r.reviewNote}”` : '.'} Editing clears the review.</p>}
          {r?.status === 'Draft' && <p className="muted" style={{ marginTop: 0 }}>Drafts are private. Administrators see only that you started one.</p>}
          {REPORT_FIELDS.map(([k, label]) => (
            <div className="field" key={k}><label htmlFor={`rf-${k}`}>{label}</label><textarea id={`rf-${k}`} value={vals[k] ?? ''} onChange={e => setVals(s => ({ ...s, [k]: e.target.value }))} /></div>
          ))}
          {r && <Counters c={r.counters} />}
          {err && <p className="err" role="alert">{err}</p>}
          <div className="form-actions">
            {r && <button className="btn ghost" onClick={() => api.download(`/api/reports/${r.id}/recap`, `momentum-${kind}-update-${period.start}.txt`).catch(e => toast(e.message))}>Download recap</button>}
            <button className="btn" disabled={busy} onClick={() => save(false)}>{r?.status === 'Submitted' ? 'Return to draft' : 'Save draft'}</button>
            <button className="btn primary" disabled={busy} onClick={() => save(true)}>{r?.status === 'Submitted' ? 'Resubmit' : 'Submit'}</button>
          </div>
          {r && (r.status === 'Submitted' || r.comments.length > 0) && <MyThread r={r} onChange={d.reload} />}
        </section>
      )}</Loaded>
    </>
  );
}
function MyThread({ r, onChange }: { r: Report; onChange: () => void }) {
  const [section, setSection] = useState('');
  return <Conversation r={r} section={section} setSection={setSection} onChange={onChange} author />;
}

type TeamRow = { memberId: string; name: string; title: string; status: string; report: Report | null };
function TeamReview() {
  const toast = useToast();
  const [kind, setKind] = useState('daily'), [scope, setScope] = useState('general'), [date, setDate] = useState(latestWeekday());
  const d = useLoad(() => api.get<{ period: Period; team: TeamRow[] }>(`/api/reports/team?kind=${kind}&scope=${scope}&date=${date}`), [kind, scope, date]);
  const [reviewing, setReviewing] = useState<TeamRow | null>(null);
  return (
    <>
      <Picker {...{ kind, setKind, scope, setScope, date, setDate }} />
      <Loaded state={d}>{({ period, team }) => (
        <>
          <p className="muted">{kind === 'daily' ? 'Daily' : 'Weekly'} updates for {periodLabel(kind, period)}. You see submitted updates only; drafts show their status.</p>
          {!team.length ? <Empty>No staff whose updates you review.</Empty> : team.map(t => (
            <section className="card" key={t.memberId}>
              <h3>{t.name}{t.title && <span className="muted" style={{ fontWeight: 400 }}> · {t.title}</span>} <Status s={t.status} />{t.report?.reviewedAt && <> <Status s="Reviewed" /></>}</h3>
              {t.report ? (
                <>
                  <ReportBody r={t.report} onChange={d.reload} author={false} />
                  {t.report.reviewedAt && <p className="muted" style={{ fontSize: 12 }}>Reviewed by {t.report.reviewedByName} on {fmtDateTime(t.report.reviewedAt)}{t.report.reviewNote ? `: “${t.report.reviewNote}”` : ''}</p>}
                  <div className="row" style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                    <button className="btn sm primary" onClick={() => setReviewing(t)}>{t.report.reviewedAt ? 'Review again' : 'Mark reviewed'}</button>
                    <button className="btn sm ghost" onClick={() => api.download(`/api/reports/${t.report!.id}/recap`, `momentum-${kind}-update-${t.name}-${period.start}.txt`).catch(e => toast(e.message))}>Download recap</button>
                  </div>
                </>
              ) : <p className="muted" style={{ margin: 0 }}>{t.status === 'Draft' ? 'Started, not submitted yet.' : 'Nothing yet.'}</p>}
            </section>
          ))}
        </>
      )}</Loaded>
      {reviewing?.report && <FormModal title={`Review ${reviewing.name}’s update`} size="narrow" submitLabel="Mark reviewed" onClose={() => setReviewing(null)}
        fields={[{ k: 'note', l: 'Note for them (optional)', t: 'textarea', help: 'Added to the conversation on their update.' }]}
        onSubmit={async v => { await api.post(`/api/reports/${reviewing.report!.id}/review`, { note: v.note ?? '', rev: reviewing.report!.rev }); toast('Marked reviewed.'); d.reload(); }} />}
    </>
  );
}

type AllRow = Report & { authorName: string; authorTitle: string };
/** Every update you can read, newest first, with filters. */
function AllUpdates() {
  const { me } = useSession();
  const toast = useToast();
  const [kind, setKind] = useState(''), [scope, setScope] = useState(''), [who, setWho] = useState(''), [q, setQ] = useState('');
  const d = useLoad(() => api.get<{ reports: AllRow[]; people: { id: string; name: string }[]; more: boolean }>(`/api/reports/all?kind=${kind}&scope=${scope}&member=${encodeURIComponent(who)}`), [kind, scope, who]);
  const text = (r: AllRow) => [r.authorName, ...REPORT_FIELDS.map(([k]) => r[k])].join(' ').toLowerCase();
  return (
    <>
      <div className="toolbar">
        <div className="tabs" style={{ margin: 0 }}>{[['', 'All'], ['daily', 'Daily'], ['weekly', 'Weekly']].map(([k, l]) => <button key={k} className={k === kind ? 'on' : ''} onClick={() => setKind(k)}>{l}</button>)}</div>
        {hasDiv(me, 'jdco') && <select aria-label="Report scope" value={scope} onChange={e => setScope(e.target.value)}><option value="">General and JD&amp;Co</option><option value="general">General</option><option value="firm">JD&amp;Co Law Firm</option></select>}
        {isAdmin(me) && <select aria-label="Person" value={who} onChange={e => setWho(e.target.value)}><option value="">Everyone</option>{(d.data?.people ?? []).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select>}
        <input type="search" placeholder="Search updates" aria-label="Search updates" value={q} onChange={e => setQ(e.target.value)} />
      </div>
      <Loaded state={d}>{({ reports, more }) => {
        const shown = q.trim() ? reports.filter(r => text(r).includes(q.trim().toLowerCase())) : reports;
        return (
          <>
            <p className="muted">{shown.length} update{shown.length === 1 ? '' : 's'}, newest first. {isAdmin(me) ? 'Yours, and submitted updates from the people you review (drafts stay private).' : 'Your own updates.'}</p>
            {!shown.length ? <Empty>No updates match.</Empty> : shown.map(r => (
              <section className="card" key={r.id}>
                <h3>{r.memberId === me.id ? 'You' : r.authorName} · {r.kind === 'daily' ? 'Daily' : 'Weekly'} · {periodLabel(r.kind, { start: r.periodStart, end: r.periodEnd })}{r.scope === 'firm' && <span className="muted" style={{ fontWeight: 400 }}> · JD&amp;Co</span>} <Status s={r.status} />{r.reviewedAt && <> <Status s="Reviewed" /></>}</h3>
                <ReportBody r={r} onChange={d.reload} author={r.memberId === me.id} />
                {r.reviewedAt && <p className="muted" style={{ fontSize: 12 }}>Reviewed by {r.reviewedByName} on {fmtDateTime(r.reviewedAt)}{r.reviewNote ? `: “${r.reviewNote}”` : ''}</p>}
                <button className="btn sm ghost" onClick={() => api.download(`/api/reports/${r.id}/recap`, `momentum-${r.kind}-update-${r.authorName}-${r.periodStart}.txt`).catch(e => toast(e.message))}>Download recap</button>
              </section>
            ))}
            {more && <p className="muted">Showing the latest 300. Choose a person or Daily / Weekly to see older ones.</p>}
          </>
        );
      }}</Loaded>
    </>
  );
}

function OneUpdate({ id }: { id: string }) {
  const { me } = useSession();
  const d = useLoad(() => api.get<{ report: Report & { authorName: string } }>(`/api/reports/${id}`), [id]);
  return (
    <Loaded state={d}>{({ report: r }) => (
      <section className="card">
        <h3>{r.memberId === me.id ? 'Your' : `${r.authorName}’s`} {r.kind} update · {periodLabel(r.kind, { start: r.periodStart, end: r.periodEnd })}{r.scope === 'firm' && <span className="muted" style={{ fontWeight: 400 }}> · JD&amp;Co</span>} <Status s={r.status} />{r.reviewedAt && <> <Status s="Reviewed" /></>}</h3>
        <ReportBody r={r} onChange={d.reload} author={r.memberId === me.id} />
        <p className="row" style={{ marginBottom: 0, justifyContent: 'space-between' }}><a href={href('updates')}>All EOD reports →</a><DeleteRecord type="eod-report" id={r.id} onDone={() => { location.hash = href('updates'); }} /></p>
      </section>
    )}</Loaded>
  );
}

export function StaffUpdates({ id = '' }: { id?: string }) {
  const { me } = useSession();
  if (id) return <><PageHead title="EOD Report" crumb={<a href={href('updates')}>EOD Report</a>} /><OneUpdate id={id} /></>;
  const [tab, setTab] = useState<'mine' | 'team' | 'all'>('mine');
  return (
    <>
      <PageHead title="EOD Report" sub="Daily and weekly updates: completed work, work in progress, blockers, decisions needed from Jasmine and next priorities. Days and weeks (Monday to Sunday) follow New York time." />
      <div className="tabs"><button className={tab === 'mine' ? 'on' : ''} onClick={() => setTab('mine')}>My update</button>
        {isAdmin(me) && <button className={tab === 'team' ? 'on' : ''} onClick={() => setTab('team')}>Team review</button>}
        <button className={tab === 'all' ? 'on' : ''} onClick={() => setTab('all')}>See all updates</button></div>
      {tab === 'all' ? <AllUpdates /> : tab === 'team' && isAdmin(me) ? <TeamReview /> : <MyUpdate />}
    </>
  );
}
