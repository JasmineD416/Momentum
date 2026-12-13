import { useState, type ReactNode } from 'react';
import { api, qs } from '../api';
import { go, href } from '../router';
import { isAdmin, useSession } from '../session';
import { PncForm } from './Pncs';
import { Confirm, DataTable, DefList, FormModal, Loaded, PageHead, Pill, useLoad, useToast, type Field, type Values } from '../ui';
import { DeleteRecord } from '../DeleteRecord';
import { CallButton } from '../CallButton';

/* Phone system: the Phone page (today, calls needing a call back, the call log), call records on PNC and client pages, unmatched calls on the PNC tracker, and the administrators' Phone settings. */

/** The Phone Centre heading in the sidebar. */
export const PhoneIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 3h4l2 5-2.5 1.5a11 11 0 0 0 6 6L16 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 5a2 2 0 0 1 2-2z" />
  </svg>
);

const toronto = (iso?: string | null) => (iso ? new Date(iso).toLocaleString('en-CA', { timeZone: 'America/Toronto', dateStyle: 'medium', timeStyle: 'short' }) : '—');
const dur = (s?: number | null) => (s ? (s < 60 ? `${s} sec` : `${Math.floor(s / 60)} min ${s % 60 ? `${s % 60} sec` : ''}`.trim()) : '');
export const phoneNumber = (n?: string | null) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(n ?? ''); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : n || 'Unknown number'; };

type Call = { number?: number | null;
  id: string; lineName: string; fromNumber: string; startedAt: string; outcome: string | null; routeMode: string; shift: string; answeredName: string | null; answeredRole: string | null;
  waitSeconds: number | null; talkSeconds: number | null; busySkipped: string; voicemailSeconds: number | null; recordingStatus: string; hasRecording: boolean; transcript: string;
  aiMessage: Record<string, string> | null; pncId: string | null; pncName: string | null; clientId: string | null; clientName: string | null;
  callerName: string; pncCreated: boolean; handledAt: string | null; handledName: string | null;
};
type Outgoing = { number?: number | null; id: string; startedAt: string; fromNumber: string; toNumber: string; status: string; error: string; talkSeconds: number | null; memberName: string; pncId: string | null; pncName: string | null; clientId: string | null; clientName: string | null };
const OUT_STATUS: Record<string, [string, string]> = {
  'calling-you': ['Ringing you', 'info'], 'calling-them': ['Calling', 'info'], connected: ['On the call', 'ok'], ended: ['Ended', 'ok'],
  'no-answer': ['No answer', 'warn'], busy: ['Busy', 'warn'], 'you-missed': ['Not placed', ''], failed: ['Failed', 'bad'],
};
const NEEDS_CALLBACK = (c: Call) => c.outcome === 'missed' || c.outcome === 'voicemail' || (c.outcome === 'ai' && !!c.aiMessage);
const OUTCOME: Record<string, [string, string]> = { answered: ['Answered', 'ok'], voicemail: ['Voicemail', 'warn'], missed: ['Missed', 'bad'], ai: ['AI agent', 'info'] };
const AI_LABELS: [string, string][] = [['caller_name', 'Name'], ['callback_number', 'Phone'], ['email', 'Email'], ['location', 'Province / state'], ['matter_type', 'Type of matter'], ['details', 'What happened'], ['best_time', 'Best time to call back'], ['urgent', 'Urgent?']];

function CallDetail({ c, onDeleted }: { c: Call; onDeleted: () => void }) {
  return (
    <>
      {c.hasRecording && <audio controls preload="none" src={`/api/phone/calls/${c.id}/recording`} style={{ width: '100%', maxWidth: 360, display: 'block', margin: '4px 0' }} />}
      {!c.hasRecording && c.outcome === 'voicemail' && <div className="muted">{c.recordingStatus === 'Failed' ? 'The recording couldn’t be copied from Telnyx yet; Momentum keeps trying.' : 'Saving the recording…'}</div>}
      {c.transcript && <div className="pre-wrap" style={{ fontSize: 13 }}><span className="muted">Transcript: </span>{c.transcript}</div>}
      {c.aiMessage && <div style={{ fontSize: 13 }}>{AI_LABELS.filter(([k]) => c.aiMessage![k]).map(([k, l]) => <div key={k}><span className="muted">{l}: </span>{c.aiMessage![k]}</div>)}</div>}
      <div className="acts-cell">{c.fromNumber && <CallButton to={c.fromNumber} pncId={c.pncId} clientId={c.clientId} label="Call back" />}<DeleteRecord type="call" id={c.id} onDone={onDeleted} /></div>
    </>
  );
}

/** The calls from a PNC's or client's number, newest first, with voicemail playback. */
export function CallList({ pncId, clientId }: { pncId?: string; clientId?: string }) {
  const toast = useToast();
  const d = useLoad(() => api.get<{ calls: Call[] }>(`/api/phone/calls?${pncId ? `pncId=${encodeURIComponent(pncId)}` : `clientId=${encodeURIComponent(clientId!)}`}`), [pncId, clientId]);
  if (d.data && !d.data.calls.length) return null;
  return (
    <section className="card"><h3>Calls</h3>
      <Loaded state={d}>{x => (
        <DataTable rows={x.calls} rowKey={c => c.id} no={c => c.number} empty="No calls."
          columns={[
            { label: 'When (Toronto)', render: c => <>{toronto(c.startedAt)}<div className="muted">{c.lineName}</div></> },
            { label: 'From', render: c => <>{phoneNumber(c.fromNumber)}{pncId && c.clientName ? <div className="muted"><a href={href(`client/${c.clientId}`)}>{c.clientName}</a></div> : clientId && c.pncName ? <div className="muted"><a href={href(`pnc/${c.pncId}`)}>{c.pncName}</a></div> : null}</> },
            { label: 'Result', render: c => { const [l, cls] = OUTCOME[c.outcome ?? ''] ?? ['In progress', '']; return <><Pill cls={cls}>{l}</Pill>{c.answeredName && <div className="muted">{c.answeredName}{c.answeredRole === 'backup' ? ' (backup)' : ''}{c.talkSeconds ? ` · ${dur(c.talkSeconds)}` : ''}</div>}{c.outcome === 'voicemail' && c.voicemailSeconds ? <div className="muted">{dur(c.voicemailSeconds)}</div> : null}</>; } },
            { label: 'Voicemail and message', render: c => <CallDetail c={c} onDeleted={d.reload} /> },
            { label: 'Call back', render: c => !NEEDS_CALLBACK(c) ? null : c.handledAt
              ? <><span className="muted">Handled{c.handledName ? ` by ${c.handledName}` : ''}</span><div><button className="btn sm ghost" onClick={async () => { await api.post(`/api/phone/calls/${c.id}/handled`, { handled: false }); d.reload(); }}>Undo</button></div></>
              : <button className="btn sm" onClick={async () => { await api.post(`/api/phone/calls/${c.id}/handled`, { handled: true }); toast('Marked handled.'); d.reload(); }}>Mark handled</button> },
          ]} />
      )}</Loaded>
      <p className="muted">Missed calls, voicemails and after-hours messages stay in intake’s attention centre until someone marks them handled, logs a contact attempt here, or the caller gets through on a later call.</p>
    </section>
  );
}

/**
 * Answered calls (and after-hours calls with no message) from numbers that match no PNC or client. They never become
 * PNCs automatically: they may be vendors, other lawyers or existing contacts. Staff create a PNC or dismiss them.
 */
export function UnmatchedCalls({ onCreated }: { onCreated: () => void }) {
  const toast = useToast();
  const d = useLoad(() => api.get<{ calls: Call[] }>('/api/phone/unmatched'), []);
  const [making, setMaking] = useState<Call | null>(null), [open, setOpen] = useState(false);
  if (!d.data?.calls.length) return null;
  const calls = d.data.calls;
  return (
    <section className="card"><h3>Unmatched calls ({calls.length}) <button className="btn sm ghost" onClick={() => setOpen(o => !o)} aria-expanded={open}>{open ? 'Hide' : 'Show'}</button></h3>
      <p className="muted">Calls from numbers that aren’t on any PNC or client. They don’t become PNCs on their own, since they may be vendors, other lawyers or existing contacts.</p>
      {open && <DataTable rows={calls} rowKey={c => c.id} no={c => c.number} empty=""
        columns={[
          { label: 'When (Toronto)', render: c => <>{toronto(c.startedAt)}<div className="muted">{c.lineName}</div></> },
          { label: 'From', render: c => <>{phoneNumber(c.fromNumber)}{c.callerName && <div className="muted">Caller ID: {c.callerName}</div>}</> },
          { label: 'Result', render: c => { const [l, cls] = OUTCOME[c.outcome ?? ''] ?? ['In progress', '']; return <><Pill cls={cls}>{l}</Pill>{c.answeredName && <div className="muted">{c.answeredName}{c.talkSeconds ? ` · ${dur(c.talkSeconds)}` : ''}</div>}</>; } },
          { label: 'Voicemail and message', render: c => <CallDetail c={c} onDeleted={d.reload} /> },
          { label: '', render: c => <div className="acts-cell"><button className="btn sm primary" onClick={() => setMaking(c)}>Create PNC</button>
            <button className="btn sm ghost" onClick={async () => { await api.post(`/api/phone/calls/${c.id}/dismiss`, {}); toast('Removed from unmatched calls.'); d.reload(); }}>Not a client</button></div> },
        ]} />}
      {making && <PncForm onClose={() => setMaking(null)}
        prefill={{ phone: phoneNumber(making.fromNumber), contactMethod: 'Phone', firstContact: new Date(making.startedAt).toLocaleDateString('en-CA', { timeZone: 'America/Toronto' }),
          name: making.callerName || '', summary: `Called ${making.lineName} on ${toronto(making.startedAt)}${making.answeredName ? `; answered by ${making.answeredName}` : ''}.` }}
        onSaved={async id => { await api.post(`/api/phone/calls/${making.id}/link`, { pncId: id }); d.reload(); onCreated(); go(`pnc/${id}`); }} />}
    </section>
  );
}

/* ---------------- Phone page: today, calls needing a call back, the call log ---------------- */

type Flat = { calls: number; live: number; answered: number; byPrimary: number; byBackup: number; voicemail: number; missed: number; afterHours: number; ai: number; avgWait: number | null; avgTalk: number | null; totalTalk: number };
type Summary = {
  total: Flat; byLine: (Flat & { key: string; name: string })[];
  people: { key: string; name: string; rang: number; answered: number; notAnswered: number; asBackup: number; skippedBusy: number; totalTalk: number; avgTalk: number | null; longest: number | null }[];
};
const torontoDate = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
const addDaysTo = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const clock = (s: number | null | undefined) => {
  if (s === null || s === undefined) return '—';
  s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
};
const rate = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '—');
const resultCell = (c: Call) => {
  const [l, cls] = OUTCOME[c.outcome ?? ''] ?? ['In progress', ''];
  return <><Pill cls={cls}>{l}</Pill>
    {c.answeredName && <div className="muted">{c.answeredName}{c.answeredRole === 'backup' ? ' (backup)' : ''}{c.talkSeconds ? ` · ${dur(c.talkSeconds)}` : ''}</div>}
    {c.outcome === 'voicemail' && c.voicemailSeconds ? <div className="muted">{dur(c.voicemailSeconds)}</div> : null}
    {c.busySkipped && <div className="muted">Skipped (on a call): {c.busySkipped}</div>}</>;
};
const whoCell = (c: Call) => (
  <>{c.pncId ? <a href={href(`pnc/${c.pncId}`)}>{c.pncName}</a> : c.clientId ? <a href={href(`client/${c.clientId}`)}>{c.clientName}</a> : <span className="muted">{c.aiMessage?.caller_name || c.callerName || 'No PNC or client'}</span>}
    {c.pncId && <span className="muted"> · PNC{c.pncCreated ? ' (new from this call)' : ''}</span>}{c.clientId && !c.pncId && <span className="muted"> · Client</span>}
    <div className="muted">{c.fromNumber ? phoneNumber(c.fromNumber) : 'Blocked number'}</div></>
);

export function PhonePage() {
  const toast = useToast();
  const { me } = useSession();
  const [date, setDate] = useState(torontoDate());
  const day = useLoad(() => api.get<{ date: string; summary: Summary; needsCallBack: Call[] }>(`/api/phone/summary${qs({ date })}`), [date]);
  const [from, setFrom] = useState(addDaysTo(torontoDate(), -6)), [to, setTo] = useState(torontoDate());
  const [text, setText] = useState(''), [q, setQ] = useState(''), [outcome, setOutcome] = useState(''), [line, setLine] = useState('');
  const filters = { from, to, q: q || undefined, outcome: outcome || undefined, line: line || undefined };
  const log = useLoad(() => api.get<{ calls: Call[]; more: boolean }>(`/api/phone/log${qs(filters)}`), [from, to, q, outcome, line]);
  const handled = async (c: Call, yes: boolean) => { await api.post(`/api/phone/calls/${c.id}/handled`, { handled: yes }); if (yes) toast('Marked handled.'); day.reload(); log.reload(); };
  const isToday = date === torontoDate();
  const out = useLoad(() => api.get<{ calls: Outgoing[] }>('/api/phone/outbound'), []);

  return (
    <>
      <PageHead title="Phone calls" sub="Calls on the Ontario and Alberta lines, by line and by person (Eastern time). Voicemails, transcripts and AI-agent messages are confidential client information: they stay in Momentum."
        actions={<><CallButton label="Make a call" className="btn primary" onEnded={() => out.reload()} />{isAdmin(me) && <a className="btn" href={href('phone-settings')}>Phone settings</a>}</>} />
      <div className="toolbar">
        <label>Day <input type="date" value={date} max={torontoDate()} onChange={e => e.target.value && setDate(e.target.value)} /></label>
        <button className="btn sm" onClick={() => setDate(addDaysTo(date, -1))}>Previous day</button>
        {!isToday && <button className="btn sm" onClick={() => setDate(torontoDate())}>Today</button>}
      </div>
      <Loaded state={day}>{({ summary: x, needsCallBack }) => (
        <>
          <div className="tiles">
            {([['Total calls', x.total.calls], ['Answered live', x.total.live ? `${x.total.answered} (${rate(x.total.answered, x.total.live)} of staffed-hours calls)` : x.total.answered], ['Voicemail', x.total.voicemail],
              ['Missed (hung up)', x.total.missed], ['After hours', `${x.total.afterHours} (${x.total.ai} to the AI agent)`], ['Avg time on call', clock(x.total.avgTalk)]] as [string, ReactNode][])
              .map(([k, v]) => <div key={k} className="tile"><div className="k">{k}</div><div className="v small">{v}</div></div>)}
          </div>
          <section className="card"><h3>{isToday ? 'Today' : date} by line</h3>
            <DataTable rows={x.byLine} rowKey={l => l.key} empty="No lines."
              columns={[
                { label: 'Line', render: l => l.name }, { label: 'Calls', num: true, render: l => l.calls }, { label: 'Staffed hours', num: true, render: l => l.live },
                { label: 'Answered live', num: true, render: l => l.answered }, { label: 'By primary', num: true, render: l => l.byPrimary }, { label: 'By backup', num: true, render: l => l.byBackup },
                { label: 'Voicemail', num: true, render: l => l.voicemail }, { label: 'Missed', num: true, render: l => l.missed }, { label: 'Answer rate', num: true, render: l => rate(l.answered, l.live) },
                { label: 'Avg wait', num: true, render: l => clock(l.avgWait) }, { label: 'Avg talk', num: true, render: l => clock(l.avgTalk) }, { label: 'After hours', num: true, render: l => l.afterHours },
              ]} />
          </section>
          <section className="card"><h3>{isToday ? 'Today' : date} by person</h3>
            <DataTable rows={x.people} rowKey={p => p.key} empty="No people."
              columns={[
                { label: 'Person', render: p => p.name }, { label: 'Times rung', num: true, render: p => p.rang }, { label: 'Answered', num: true, render: p => p.answered },
                { label: 'Rang, not answered', num: true, render: p => p.notAnswered }, { label: 'As backup', num: true, render: p => p.asBackup }, { label: 'Skipped (on a call)', num: true, render: p => p.skippedBusy },
                { label: 'Total talk', num: true, render: p => clock(p.totalTalk) }, { label: 'Avg talk', num: true, render: p => clock(p.avgTalk) }, { label: 'Longest', num: true, render: p => clock(p.longest) },
              ]} />
          </section>
          <section className={`card${needsCallBack.length ? ' fax-alert warn' : ''}`}><h3>Needs a call back ({needsCallBack.length})</h3>
            <p className="muted">Missed calls, voicemails and after-hours messages from the last 14 days, until someone marks them handled, logs a contact attempt on the PNC, or the caller gets through on a later call.</p>
            <DataTable rows={needsCallBack} rowKey={c => c.id} empty="No one is waiting for a call back."
              columns={[
                { label: 'When (Toronto)', render: c => <>{toronto(c.startedAt)}<div className="muted">{c.lineName}</div></> },
                { label: 'Caller', render: whoCell }, { label: 'Result', render: resultCell },
                { label: 'Voicemail and message', render: c => <CallDetail c={c} onDeleted={() => { day.reload(); log.reload(); }} /> },
                { label: '', render: c => <button className="btn sm" onClick={() => handled(c, true)}>Mark handled</button> },
              ]} />
          </section>
        </>
      )}</Loaded>

      {!!out.data?.calls.length && <section className="card"><h3>Outgoing calls</h3>
        <DataTable rows={out.data.calls} rowKey={c => c.id} no={c => c.number} empty=""
          columns={[
            { label: 'When (Toronto)', render: c => <>{toronto(c.startedAt)}<div className="muted">From {phoneNumber(c.fromNumber)}</div></> },
            { label: 'To', render: c => <>{c.pncId ? <a href={href(`pnc/${c.pncId}`)}>{c.pncName}</a> : c.clientId ? <a href={href(`client/${c.clientId}`)}>{c.clientName}</a> : null}<div className={c.pncId || c.clientId ? 'muted' : ''}>{phoneNumber(c.toNumber)}</div></> },
            { label: 'Placed by', render: c => c.memberName },
            { label: 'Result', render: c => { const [l, cls] = OUT_STATUS[c.status] ?? [c.status, '']; return <><Pill cls={cls}>{l}</Pill>{c.talkSeconds ? <div className="muted">{dur(c.talkSeconds)}</div> : null}{c.error && <div className="muted">{c.error}</div>}</>; } },
            { label: '', render: c => <CallButton to={c.toNumber} pncId={c.pncId} clientId={c.clientId} label="Call again" onEnded={() => out.reload()} /> },
          ]} />
        <p className="muted">{isAdmin(me) ? 'Everyone’s' : 'Your'} latest 100 outgoing calls from Momentum.</p>
      </section>}

      <section className="card"><h3>Call log</h3>
        <form className="toolbar" onSubmit={e => { e.preventDefault(); setQ(text.trim()); }}>
          <label>From <input type="date" value={from} onChange={e => e.target.value && setFrom(e.target.value)} /></label>
          <label>To <input type="date" value={to} onChange={e => e.target.value && setTo(e.target.value)} /></label>
          <label>Result <select value={outcome} onChange={e => setOutcome(e.target.value)}><option value="">All</option>{Object.entries(OUTCOME).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select></label>
          <label>Line <select value={line} onChange={e => setLine(e.target.value)}><option value="">Both</option><option value="ontario">Ontario</option><option value="alberta">Alberta</option></select></label>
          <input type="search" placeholder="Name, number or words in a message" value={text} onChange={e => { setText(e.target.value); if (!e.target.value) setQ(''); }} aria-label="Search calls" />
          <button className="btn sm" type="submit">Search</button>
          {isAdmin(me) && <button className="btn sm" type="button" onClick={() => api.download(`/api/phone/log.csv${qs(filters)}`, `calls-${from}-to-${to}.csv`).catch(e => toast((e as Error).message))}>Export CSV (opens in Excel)</button>}
        </form>
        <Loaded state={log}>{({ calls, more }) => (
          <>
            <DataTable rows={calls} rowKey={c => c.id} no={c => c.number} empty="No calls match."
              columns={[
                { label: 'When (Toronto)', render: c => <>{toronto(c.startedAt)}<div className="muted">{c.lineName}{c.routeMode === 'after_hours' ? ' · after hours' : ''}</div></> },
                { label: 'Caller', render: whoCell }, { label: 'Result', render: resultCell },
                { label: 'Wait', num: true, render: c => (c.outcome === 'answered' ? clock(c.waitSeconds) : '—') },
                { label: 'Voicemail and message', render: c => <CallDetail c={c} onDeleted={() => { day.reload(); log.reload(); }} /> },
                { label: 'Call back', render: c => !NEEDS_CALLBACK(c) ? null : c.handledAt
                  ? <><span className="muted">Handled{c.handledName ? ` by ${c.handledName}` : ''}</span><div><button className="btn sm ghost" onClick={() => handled(c, false)}>Undo</button></div></>
                  : <button className="btn sm" onClick={() => handled(c, true)}>Mark handled</button> },
              ]} />
            {more && <p className="muted">Showing the latest 500 calls. Narrow the dates or search to see older ones.</p>}
          </>
        )}</Loaded>
        <p className="muted">Playing a voicemail{isAdmin(me) ? ' and exporting the log are' : ' is'} recorded in the audit log. The export has no recordings, transcripts or messages.</p>
      </section>
    </>
  );
}

/* ---------------- Phone settings (administrators) ---------------- */

type Person = { key: string; name: string; memberId: string | null; cell?: string };
type Line = { label: string; number: string; otherNumbers: string[]; greeting: string; greetingAudioUrl: string };
type Shift = { name: string; days: number[]; start: string; end: string; primary: string; backup: { ontario: string | null; alberta: string | null } };
type Settings = {
  firmName: string; ringSeconds: number; people: Person[]; lines: { ontario: Line; alberta: Line }; shifts: Shift[];
  holidays: { ontario: string[]; alberta: string[] }; directLines: { number: string; person: string }[]; aiAssistantId: string; requireSignature: boolean; rev: number;
  intakePerson: string | null; alertEmails: string[]; notifyFromName: string; notifyFromEmail: string;
  reportEmails: string[]; nightlyReport: boolean; nightlyTime: string; weeklyReport: boolean; weeklyDay: number; weeklyTime: string;
};
type SettingsData = { settings: Settings; staff: { id: string; name: string; sipUsername: string }[]; setup: { webhookToken: boolean; signingKey: boolean; apiKey: boolean; twilio: boolean; baseUrl: string } };
const DAYS: [string, string][] = [['1', 'Mon'], ['2', 'Tue'], ['3', 'Wed'], ['4', 'Thu'], ['5', 'Fri'], ['6', 'Sat'], ['7', 'Sun']];
const LINES = ['ontario', 'alberta'] as const;
const daysText = (d: number[]) => (d.join() === '1,2,3,4,5' ? 'Mon–Fri' : d.map(n => DAYS[n - 1][1]).join(', '));
const strip = ({ rev: _r, ...s }: Settings & { updatedAt?: unknown; timezone?: unknown }) => { const { updatedAt: _u, timezone: _t, ...rest } = s as any; return rest; };

export function PhoneSettings() {
  const toast = useToast();
  const d = useLoad(() => api.get<SettingsData>('/api/phone/settings'), []);
  const sent = useLoad(() => api.get<{ sent: { kind: string; period: string; sentAt: string; status: string; error: string }[] }>('/api/phone/reports/sent'), []);
  const [modal, setModal] = useState<'' | 'people' | 'general' | 'intake' | 'reports' | 'holidays' | `line:${string}` | `shift:${number}`>('');
  const [removing, setRemoving] = useState<number | null>(null);

  return (
    <>
      <PageHead title="Phone settings" sub="Who answers the Ontario and Alberta lines and when (Eastern time), ring time, voicemail greetings and holidays. Telnyx and Twilio keys are server secrets and are never shown here." />
      <Loaded state={d}>{({ settings: s, staff, setup }) => {
        const nameOf = (k: string | null) => (k ? s.people.find(p => p.key === k)?.name ?? k : 'General voicemail');
        const personOpts: [string, string][] = s.people.map(p => [p.key, p.name]);
        const sipOf = (memberId: string | null) => staff.find(m => m.id === memberId)?.sipUsername ?? '';
        const save = async (next: Settings, sipUsernames: Record<string, string> = {}) => {
          await api.put('/api/phone/settings', { settings: strip(next as any), sipUsernames, rev: s.rev });
          toast('Phone settings saved.'); d.reload();
        };
        const hook = (p: string) => `${setup.baseUrl}/hooks/phone/<PHONE_WEBHOOK_TOKEN>/${p}`;
        const telnyx = setup.apiKey && setup.signingKey;
        const missing = [!setup.webhookToken && 'PHONE_WEBHOOK_TOKEN', !telnyx && !setup.twilio && 'TELNYX_API_KEY and TELNYX_PUBLIC_KEY, or TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN'].filter(Boolean);
        const unlinked = telnyx || !setup.twilio ? s.people.filter(p => !p.memberId || !sipOf(p.memberId)) : [];
        const noCell = setup.twilio ? s.people.filter(p => !p.cell) : [];
        const ready = (on: boolean, keys: string) => (on ? <span style={{ color: 'var(--ok)' }}>Ready</span> : <span className="muted">Not set up ({keys} not on the server)</span>);
        const shiftIdx = modal.startsWith('shift:') ? Number(modal.slice(6)) : -1;
        const editShift = shiftIdx >= 0 ? s.shifts[shiftIdx] : undefined;
        const lineKey = modal.startsWith('line:') ? (modal.slice(5) as 'ontario' | 'alberta') : null;
        return (
          <>
            <section className={`card${missing.length || unlinked.length ? ' fax-alert warn' : ''}`}><h3>Connection to the phone company</h3>
              <DefList items={[
                ['Server settings', missing.length ? <span style={{ color: 'var(--bad)' }}>Missing on the server: {missing.join('; ')}</span> : <span style={{ color: 'var(--ok)' }}>Ready</span>],
                ['Telnyx', ready(telnyx, 'TELNYX_API_KEY and TELNYX_PUBLIC_KEY')],
                ['Twilio', ready(setup.twilio, 'TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN')],
                ...(unlinked.length ? [['Telnyx: people ready', <span style={{ color: 'var(--bad)' }}>Not yet: {unlinked.map(p => p.name).join(', ')} (no staff member or SIP username). Calls skip them.</span>] as [string, ReactNode]] : []),
                ...(noCell.length ? [['Twilio: people ready', <span style={{ color: 'var(--bad)' }}>Not yet: {noCell.map(p => p.name).join(', ')} (no cell number). Calls skip them.</span>] as [string, ReactNode]] : []),
                ['Telnyx TeXML Voice URL', <code className="hash">{hook('inbound')}</code>],
                ['Telnyx TeXML status callback', <code className="hash">{hook('call-status')}</code>],
                ['Telnyx AI assistant save_message webhook', <code className="hash">{hook('ai-message')}</code>],
                ['Twilio “A call comes in” (HTTP POST)', <code className="hash">{hook('inbound')}</code>],
                ['Twilio “Call status changes”', <code className="hash">{hook('call-status')}</code>],
                ['Signature check', <>Twilio’s signature is always checked. Telnyx: {s.requireSignature ? 'required on every request' : 'checked when Telnyx signs a request'}. The secret in the address is always required.</>],
              ]} />
              {setup.twilio && <p className="muted">On Twilio, calls ring each person’s cell. When they pick up they hear “… call. Press 1 to answer”; if they don’t press 1 (or their voicemail answers), the next person rings. The after-hours AI assistant is Telnyx only: on Twilio, after-hours callers reach voicemail.</p>}
              <p className="muted">Setup steps, the after-hours assistant, the cell-phone safety net and the test checklist are in GO-LIVE.md, section 15 (Telnyx) and 15A (Twilio).</p>
            </section>

            <section className="card"><h3>People <button className="btn sm" onClick={() => setModal('people')}>Edit</button></h3>
              <DataTable rows={s.people} rowKey={p => p.key} empty="No people."
                columns={[
                  { label: 'Name in the schedule', render: p => p.name },
                  { label: 'Momentum staff member', render: p => staff.find(m => m.id === p.memberId)?.name ?? <span style={{ color: 'var(--bad)' }}>Not linked</span> },
                  { label: 'SIP username (softphone login)', render: p => sipOf(p.memberId) || <span className="muted">—</span> },
                  { label: 'Cell (rings on Twilio)', render: p => (p.cell ? phoneNumber(p.cell) : <span className="muted">—</span>) },
                ]} />
            </section>

            <section className="card"><h3>Shifts (Eastern time) <button className="btn sm" onClick={() => setModal(`shift:${s.shifts.length}`)}>Add shift</button></h3>
              <DataTable rows={s.shifts} rowKey={x => `${x.start}-${x.name}`} empty="No shifts: every call goes to the after-hours AI agent."
                columns={[
                  { label: 'Shift', render: x => <>{x.name}<div className="muted">{daysText(x.days)} · {x.start}–{x.end}</div></> },
                  { label: 'Rings first', render: x => nameOf(x.primary) },
                  { label: 'Ontario: then', render: x => <>{nameOf(x.backup.ontario)}{x.backup.ontario && <div className="muted">then general voicemail</div>}</> },
                  { label: 'Alberta: then', render: x => <>{nameOf(x.backup.alberta)}{x.backup.alberta && <div className="muted">then general voicemail</div>}</> },
                  { label: '', render: (_x, i) => <div className="acts-cell"><button className="btn sm" onClick={() => setModal(`shift:${i}`)}>Edit</button><button className="btn sm ghost" onClick={() => setRemoving(i)}>Remove</button></div> },
                ]} />
              <p className="muted">Each person rings for {s.ringSeconds} seconds. Anyone already on a call, or whose phone is ringing with another caller, is skipped. Outside these shifts, on weekends and on holidays, the after-hours AI agent answers{s.aiAssistantId ? '' : ' (not set up yet: callers reach the line’s general voicemail)'}.</p>
            </section>

            <section className="card"><h3>Lines</h3>
              <DataTable rows={[...LINES]} rowKey={k => k} empty=""
                columns={[
                  { label: 'Line', render: k => <>{s.lines[k].label}<div className="muted">{s.lines[k].number ? phoneNumber(s.lines[k].number) : <span style={{ color: 'var(--bad)' }}>No number yet</span>}</div>{!!s.lines[k].otherNumbers?.length && <div className="muted">Also: {s.lines[k].otherNumbers.map(phoneNumber).join(', ')}</div>}</> },
                  { label: 'General voicemail greeting', render: k => s.lines[k].greetingAudioUrl ? <>Recorded greeting<div className="muted">{s.lines[k].greetingAudioUrl}</div></> : <span style={{ fontSize: 13 }}>{s.lines[k].greeting}</span> },
                  { label: 'Holidays', render: k => s.holidays[k].length ? s.holidays[k].join(', ') : <span className="muted">None</span> },
                  { label: '', render: k => <button className="btn sm" onClick={() => setModal(`line:${k}`)}>Edit</button> },
                ]} />
              <div className="form-actions" style={{ justifyContent: 'flex-start' }}><button className="btn sm" onClick={() => setModal('holidays')}>Edit holidays</button></div>
            </section>

            <section className="card"><h3>Intake alerts <button className="btn sm" onClick={() => setModal('intake')}>Edit</button></h3>
              <DefList items={[['Intake person', s.intakePerson ? nameOf(s.intakePerson) : <span style={{ color: 'var(--bad)' }}>Not set: administrators get the alerts, and new callers’ PNCs are unassigned</span>],
                ['Also email', s.alertEmails.join(', ') || 'No one else'],
                ['Send alert emails from', s.notifyFromEmail ? `${s.notifyFromName} <${s.notifyFromEmail}>` : <span style={{ color: 'var(--bad)' }}>Not set: no alert emails are sent (attention centre alerts still work)</span>]]} />
              <p className="muted">Callers with no PNC or client who leave a voicemail, hang up before anyone answers, or leave a message with the AI agent become a New PNC assigned to the intake person. Missed calls, voicemails and AI messages alert the intake person in the attention centre and by email (the caller and number only, with a link; recordings and messages stay in Momentum).</p>
            </section>

            <section className="card"><h3>Nightly and weekly emails <button className="btn sm" onClick={() => setModal('reports')}>Edit</button></h3>
              <DefList items={[
                ['Send to', s.reportEmails.join(', ') || <span style={{ color: 'var(--bad)' }}>No one yet: no report emails are sent</span>],
                ['Nightly call log', s.nightlyReport ? `Every day at ${s.nightlyTime} Eastern` : 'Off'],
                ['Weekly numbers', s.weeklyReport ? `${DAYS[s.weeklyDay - 1][1]} at ${s.weeklyTime} Eastern, for the Monday–Sunday before` : 'Off'],
                ['Sent from', s.notifyFromEmail ? `${s.notifyFromName} <${s.notifyFromEmail}>` : <span style={{ color: 'var(--bad)' }}>Not set (see Intake alerts)</span>],
                ['Preview', <><a href="/api/phone/reports/preview?kind=nightly" target="_blank" rel="noopener">Tonight’s call log</a> · <a href="/api/phone/reports/preview?kind=weekly" target="_blank" rel="noopener">Last week’s numbers</a></>],
              ]} />
              <p className="muted">The nightly email has the day’s numbers by line and by person, who needs a call back, and every call (time, line, number, result). The weekly email adds the week before for comparison and the intake numbers from the PNC tracker: new PNCs, contacted within 1 business day, follow-ups due and done, consults booked, retained and conversion, by case type and by how they found the firm. No recordings, transcripts or messages are emailed.</p>
              {!!sent.data?.sent.length && <DataTable rows={sent.data.sent} rowKey={x => `${x.kind}-${x.period}`} empty=""
                columns={[{ label: 'Email', render: x => (x.kind === 'nightly' ? `Call log, ${x.period}` : `Week of ${x.period}`) }, { label: 'Sent (Toronto)', render: x => toronto(x.sentAt) },
                  { label: 'Result', render: x => <><Pill cls={x.status === 'Sent' ? 'ok' : 'bad'}>{x.status}</Pill>{x.error && <div className="muted">{x.error}</div>}</> }]} />}
              <div className="form-actions" style={{ justifyContent: 'flex-start' }}>
                <button className="btn sm" disabled={!s.reportEmails.length} onClick={async () => { try { await api.post('/api/phone/reports/send', { kind: 'nightly' }); toast('Today’s call log sent.'); } catch (e) { toast((e as Error).message); } }}>Send today’s call log now</button>
                <button className="btn sm" disabled={!s.reportEmails.length} onClick={async () => { try { await api.post('/api/phone/reports/send', { kind: 'weekly' }); toast('Last week’s numbers sent.'); } catch (e) { toast((e as Error).message); } }}>Send last week’s numbers now</button>
              </div>
            </section>

            <section className="card"><h3>General <button className="btn sm" onClick={() => setModal('general')}>Edit</button></h3>
              <DefList items={[['Firm name (used in greetings)', s.firmName], ['Ring time per person', `${s.ringSeconds} seconds`], ['After-hours AI assistant ID', s.aiAssistantId || 'Not set'],
                ['Direct lines', s.directLines.length ? s.directLines.map(x => `${phoneNumber(x.number)} → ${nameOf(x.person)}`).join(' · ') : 'None'],
                ['Require Telnyx signatures', s.requireSignature ? 'Yes' : 'No (switch on once a test call shows Telnyx signs them)']]} />
            </section>

            {modal === 'people' && (() => {
              const memberOpts: [string, string][] = staff.map(m => [m.id, m.name]);
              const guess = (p: Person) => p.memberId ?? staff.find(m => m.name.toLowerCase().startsWith(p.name.toLowerCase()))?.id ?? '';
              const fields: Field[] = s.people.flatMap(p => [
                { k: `h-${p.key}`, l: p.name, t: 'h' as const },
                { k: `m-${p.key}`, l: 'Momentum staff member', t: 'select' as const, o: memberOpts, help: p.memberId ? undefined : 'Suggested from the name; check it before saving.' },
                { k: `s-${p.key}`, l: 'SIP username (Telnyx)', help: 'The username of their Telnyx SIP credential connection, e.g. momentum' + p.key },
                { k: `c-${p.key}`, l: 'Cell number (Twilio)', t: 'tel' as const, help: 'Twilio rings this. On a Twilio trial, add it in Twilio under Verified Caller IDs first.' },
              ]);
              const initial: Values = Object.fromEntries(s.people.flatMap(p => [[`m-${p.key}`, guess(p)], [`s-${p.key}`, sipOf(guess(p))], [`c-${p.key}`, p.cell ?? '']]));
              return <FormModal title="People who answer the phones" fields={fields} initial={initial} onClose={() => setModal('')}
                onSubmit={async v => {
                  const people = s.people.map(p => ({ ...p, memberId: v[`m-${p.key}`] || null, cell: String(v[`c-${p.key}`] ?? '').trim() }));
                  const sips: Record<string, string> = {};
                  for (const p of people) if (p.memberId) sips[p.memberId] = String(v[`s-${p.key}`] ?? '').trim();
                  await save({ ...s, people }, sips);
                }} />;
            })()}

            {modal.startsWith('shift:') && <FormModal title={editShift ? `Edit ${editShift.name}` : 'Add shift'} onClose={() => setModal('')}
              fields={[
                { k: 'name', l: 'Name', req: true }, { k: 'days', l: 'Days', t: 'multi', o: DAYS },
                { k: 'start', l: 'Starts (Eastern, HH:MM)', req: true }, { k: 'end', l: 'Ends (Eastern, HH:MM)', req: true, help: 'The shift ends just before this time.' },
                { k: 'primary', l: 'Rings first (both lines)', t: 'select', o: personOpts, req: true },
                { k: 'ontario', l: 'Ontario: if busy or no answer', t: 'select', o: personOpts, blank: 'General voicemail' },
                { k: 'alberta', l: 'Alberta: if busy or no answer', t: 'select', o: personOpts, blank: 'General voicemail' },
              ]}
              initial={editShift ? { ...editShift, days: editShift.days.map(String), ontario: editShift.backup.ontario ?? '', alberta: editShift.backup.alberta ?? '' } : { days: ['1', '2', '3', '4', '5'] }}
              onSubmit={async v => {
                const shift: Shift = { name: v.name, days: (v.days ?? []).map(Number).sort(), start: v.start, end: v.end, primary: v.primary, backup: { ontario: v.ontario || null, alberta: v.alberta || null } };
                const shifts = [...s.shifts]; shifts[shiftIdx] = shift;
                await save({ ...s, shifts: shifts.sort((a, b) => a.start.localeCompare(b.start)) });
              }} />}

            {lineKey && <FormModal title={`Edit ${s.lines[lineKey].label}`} onClose={() => setModal('')}
              fields={[{ k: 'label', l: 'Name shown on staff phones', req: true }, { k: 'number', l: 'Phone number', t: 'tel', help: '10 digits, e.g. (416) 555-0100' },
                { k: 'otherNumbers', l: 'Other numbers for this line (optional)', t: 'textarea', rows: 2, help: 'One per line. Calls to these ring exactly like the main number: use it for a test number (such as a Twilio trial number), or add the RingCentral number before its port completes.' },
                { k: 'greeting', l: 'General voicemail greeting (read aloud)', t: 'textarea', req: true }, { k: 'greetingAudioUrl', l: 'Or a recorded greeting (HTTPS link to an MP3)', t: 'url' }]}
              initial={{ ...s.lines[lineKey], otherNumbers: (s.lines[lineKey].otherNumbers ?? []).join('\n') }}
              onSubmit={async v => save({ ...s, lines: { ...s.lines, [lineKey]: { label: v.label, number: v.number ?? '', otherNumbers: String(v.otherNumbers ?? '').split('\n').map(x => x.trim()).filter(Boolean), greeting: v.greeting, greetingAudioUrl: v.greetingAudioUrl ?? '' } } })} />}

            {modal === 'holidays' && <FormModal title="Holidays" onClose={() => setModal('')}
              intro={<p className="muted">One date per line (YYYY-MM-DD). On these days the after-hours AI agent answers that line all day.</p>}
              fields={LINES.map(k => ({ k, l: s.lines[k].label, t: 'textarea' as const, rows: 6 }))}
              initial={{ ontario: s.holidays.ontario.join('\n'), alberta: s.holidays.alberta.join('\n') }}
              onSubmit={async v => {
                const list = (t: string) => [...new Set(String(t ?? '').split(/[\s,]+/).filter(Boolean))].sort();
                await save({ ...s, holidays: { ontario: list(v.ontario), alberta: list(v.alberta) } });
              }} />}

            {modal === 'intake' && <FormModal title="Intake alerts" onClose={() => setModal('')}
              fields={[
                { k: 'intakePerson', l: 'Intake person', t: 'select', o: personOpts, blank: 'No one (administrators get the alerts)' },
                { k: 'alertEmails', l: 'Also email (optional)', t: 'textarea', rows: 2, help: 'One address per line.' },
                { k: 'notifyFromName', l: 'Sender name' }, { k: 'notifyFromEmail', l: 'Sender address', t: 'email', help: 'An address on a domain verified in Amazon SES, e.g. the one Fax Centre uses.' },
              ]}
              initial={{ ...s, intakePerson: s.intakePerson ?? '', alertEmails: s.alertEmails.join('\n') }}
              onSubmit={async v => save({ ...s, intakePerson: v.intakePerson || null, alertEmails: String(v.alertEmails ?? '').split(/[\s,;]+/).filter(Boolean), notifyFromName: (v.notifyFromName ?? '').trim() || 'Momentum Phones', notifyFromEmail: (v.notifyFromEmail ?? '').trim() })} />}

            {modal === 'reports' && <FormModal title="Nightly and weekly emails" onClose={() => setModal('')}
              fields={[
                { k: 'reportEmails', l: 'Send to', t: 'textarea', rows: 3, help: 'One address per line. Leave blank to send no report emails.' },
                { k: 'nightlyReport', l: 'Nightly call log', t: 'check', cl: 'Send every day' }, { k: 'nightlyTime', l: 'Nightly time (Eastern, HH:MM)', req: true },
                { k: 'weeklyReport', l: 'Weekly numbers', t: 'check', cl: 'Send every week' }, { k: 'weeklyDay', l: 'Weekly day', t: 'select', o: DAYS, req: true },
                { k: 'weeklyTime', l: 'Weekly time (Eastern, HH:MM)', req: true },
              ]}
              initial={{ ...s, reportEmails: s.reportEmails.join('\n'), weeklyDay: String(s.weeklyDay) }}
              onSubmit={async v => save({ ...s, reportEmails: String(v.reportEmails ?? '').split(/[\s,;]+/).filter(Boolean), nightlyReport: !!v.nightlyReport, nightlyTime: String(v.nightlyTime).trim(),
                weeklyReport: !!v.weeklyReport, weeklyDay: Number(v.weeklyDay) || 1, weeklyTime: String(v.weeklyTime).trim() })} />}

            {modal === 'general' && <FormModal title="General phone settings" onClose={() => setModal('')}
              fields={[
                { k: 'firmName', l: 'Firm name (used in greetings)', req: true }, { k: 'ringSeconds', l: 'Ring time per person (seconds)', t: 'number', req: true },
                { k: 'aiAssistantId', l: 'After-hours AI assistant ID', help: 'From Telnyx › AI Assistants (starts with assistant-). Blank: after-hours calls go to general voicemail.' },
                { k: 'directLines', l: 'Direct lines (optional)', t: 'textarea', help: `One per line: the number, then whose line it is, e.g. (416) 555-0123 jomel. People: ${s.people.map(p => p.key).join(', ')}.` },
                { k: 'requireSignature', l: 'Require Telnyx signatures', t: 'check', cl: 'Refuse any request Telnyx hasn’t signed' },
              ]}
              initial={{ ...s, directLines: s.directLines.map(x => `${x.number} ${x.person}`).join('\n') }}
              onSubmit={async v => {
                const directLines = String(v.directLines ?? '').split('\n').map(l => l.trim()).filter(Boolean).map(l => { const m = /^(.*\d)\s+([a-z][a-z0-9_-]*)$/i.exec(l); return { number: m?.[1] ?? l, person: (m?.[2] ?? '').toLowerCase() }; });
                await save({ ...s, firmName: v.firmName, ringSeconds: Number(v.ringSeconds), aiAssistantId: (v.aiAssistantId ?? '').trim(), directLines, requireSignature: !!v.requireSignature });
              }} />}

            {removing !== null && <Confirm title={`Remove ${s.shifts[removing].name}?`} label="Remove shift" onClose={() => setRemoving(null)}
              text="Calls during these hours will go to the after-hours AI agent instead."
              onConfirm={async () => { await save({ ...s, shifts: s.shifts.filter((_x, i) => i !== removing) }); }} />}
          </>
        );
      }}</Loaded>
    </>
  );
}
