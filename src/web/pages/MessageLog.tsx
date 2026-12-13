import { useState } from 'react';
import { MESSAGE_CHANNELS, MESSAGE_FROM_TYPES, MESSAGE_RESPONSE_METHODS } from '../../shared/constants';
import { api } from '../api';
import { businessToday, fmtDate, fmtDateTime } from '../format';
import { go } from '../router';
import { isAdmin, memberOptions, useSession, isOwner } from '../session';
import { Confirm, DataTable, DefList, FormModal, Loaded, Modal, PageHead, Status, useLoad, useToast, type Field, type Values } from '../ui';

type Msg = { number?: number | null;
  id: string; receivedAt: string; channel: string; fromName: string; fromType: string; organization: string; phone: string; email: string;
  regarding: string; message: string; forMemberId: string; forName: string | null; urgency: string; respondBy: string; status: string;
  responseMethod: string; responseNotes: string; respondedAt: string | null; respondedByName: string | null;
  createdByName: string | null; createdAt: string; updatedAt: string; rev: number;
};

const OPEN = ['Open', 'In progress'];
const VIEWS: [string, string][] = [['open', 'All open'], ['mine', 'For me'], ['done', 'Answered'], ['all', 'Everything']];
/** An ISO time as the value a datetime-local input expects, in this computer's time zone. */
const localInput = (iso?: string) => { const d = iso ? new Date(iso) : new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
const short = (s: string, n = 90) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export function MessageLog({ openId }: { openId?: string }) {
  const { me } = useSession();
  const [view, setView] = useState('open');
  const [form, setForm] = useState<{ msg?: Msg } | null>(null);
  const [open, setOpen] = useState<string | null>(openId || null);
  const [answering, setAnswering] = useState<Msg | null>(null);
  const list = useLoad(() => api.get<{ messages: Msg[]; counts: { open: number; mine: number } }>(`/api/message-log?view=${view}`), [view]);
  const today = businessToday();
  const reload = () => list.reload();
  const close = () => { setOpen(null); if (openId) go('message-log'); };
  const counts = list.data?.counts;

  return (
    <>
      <PageHead title="Message tracker" sub="Incoming calls, voicemails, emails and other messages that aren’t PNCs. Log each one for the person who should answer it; it stays open, and in their Attention Centre, until it’s marked answered."
        actions={<button className="btn primary" onClick={() => setForm({})}>+ Log a message</button>} />
      <div className="tabs">{VIEWS.map(([k, l]) => (
        <button key={k} type="button" className={k === view ? 'on' : ''} aria-pressed={k === view} onClick={() => setView(k)}>
          {l}{counts && k === 'open' ? ` (${counts.open})` : counts && k === 'mine' ? ` (${counts.mine})` : ''}
        </button>
      ))}</div>
      <Loaded state={list}>{d => (
        <DataTable rows={d.messages} rowKey={x => x.id} no={x => x.number}
          empty={view === 'done' ? 'No answered messages yet.' : view === 'mine' ? 'Nothing waiting for you.' : 'No open messages.'}
          search={{ placeholder: 'Search messages', text: x => [x.fromName, x.organization, x.fromType, x.phone, x.email, x.regarding, x.message, x.forName, x.channel, x.responseNotes].join(' ') }}
          rowClass={x => (OPEN.includes(x.status) && x.respondBy && x.respondBy < today ? 'overdue' : '')}
          columns={[
            { label: 'Came in', render: x => <>{fmtDateTime(x.receivedAt)}<div className="muted">{x.channel}</div></> },
            { label: 'From', render: x => <><button type="button" className="linkish name" onClick={() => setOpen(x.id)}>{x.fromName}</button>
              <div className="muted">{[x.fromType, x.organization].filter(Boolean).join(' · ') || x.phone || x.email}</div></> },
            { label: 'Regarding', render: x => <>{x.regarding && <strong>{x.regarding}</strong>}<div>{short(x.message)}</div></> },
            { label: 'For', render: x => x.forName ?? '—' },
            { label: 'Urgency', render: x => x.urgency === 'Urgent' ? <Status s="Urgent" /> : <span className="muted">Normal</span> },
            { label: 'Answer by', render: x => x.respondBy ? fmtDate(x.respondBy) : '—' },
            { label: 'Status', render: x => <><Status s={x.status} />{x.respondedByName && !OPEN.includes(x.status) && <div className="muted">{x.respondedByName}</div>}</> },
            { label: '', render: x => OPEN.includes(x.status) ? <button className="btn sm" onClick={() => setAnswering(x)}>Mark answered</button> : null },
          ]} />
      )}</Loaded>

      {form && <MessageForm msg={form.msg} onClose={() => setForm(null)} onSaved={() => { setForm(null); reload(); }} />}
      {open && !form && !answering && <MessageView id={open} admin={isAdmin(me)} owner={isOwner(me)} onClose={close}
        onEdit={m => setForm({ msg: m })} onAnswer={m => setAnswering(m)} onChanged={reload} onDeleted={() => { close(); reload(); }} />}
      {answering && <AnswerForm msg={answering} onClose={() => setAnswering(null)} onSaved={() => { setAnswering(null); reload(); }} />}
    </>
  );
}

function MessageForm({ msg, onClose, onSaved }: { msg?: Msg; onClose: () => void; onSaved: () => void }) {
  const { members, me } = useSession();
  const toast = useToast();
  const staff = memberOptions(members, 'jdco');
  if (msg && !staff.some(([id]) => id === msg.forMemberId)) staff.push([msg.forMemberId, `${msg.forName ?? 'Former staff'} (access off)`]);
  const closed = !!msg && !OPEN.includes(msg.status);
  const fields: Field[] = [
    { k: 'h1', l: 'The message', t: 'h' },
    { k: 'receivedAt', l: 'When it came in', t: 'datetime', req: true }, { k: 'channel', l: 'How it came in', t: 'select', blank: false, o: MESSAGE_CHANNELS, req: true },
    { k: 'fromName', l: 'From (name)', req: true }, { k: 'fromType', l: 'Who they are', t: 'select', o: MESSAGE_FROM_TYPES },
    { k: 'organization', l: 'Organization or firm' }, { k: 'phone', l: 'Phone', t: 'tel' }, { k: 'email', l: 'Email', t: 'email' },
    { k: 'regarding', l: 'Regarding', help: 'File number or matter, or a short subject.' },
    { k: 'message', l: 'Message', t: 'textarea', req: true, full: true },
    { k: 'h2', l: 'Who answers it', t: 'h' },
    { k: 'forMemberId', l: 'For (who should answer)', t: 'select', o: staff, req: true }, { k: 'urgency', l: 'Urgency', t: 'select', blank: false, o: ['Normal', 'Urgent'] },
    { k: 'respondBy', l: 'Answer by', t: 'date', help: 'Optional. After this date it shows as overdue.' },
    { k: 'status', l: 'Status', t: 'select', blank: false, o: closed ? ['Open', 'In progress', msg!.status] : ['Open', 'In progress'], help: closed ? 'Choose Open or In progress to reopen it.' : 'Close it with Mark answered.' },
  ];
  const initial: Values = msg ? { ...msg, receivedAt: localInput(msg.receivedAt) } : { receivedAt: localInput(), channel: 'Phone call', urgency: 'Normal', status: 'Open', forMemberId: me.id };
  return (
    <FormModal title={msg ? 'Edit message' : 'Log a message'} fields={fields} initial={initial} onClose={onClose} submitLabel={msg ? 'Save' : 'Log message'}
      note="Write enough for someone else to answer it: who, how to reach them, and what they need."
      onSubmit={async v => {
        const payload = {
          receivedAt: new Date(v.receivedAt).toISOString(), channel: v.channel, fromName: v.fromName, fromType: v.fromType ?? '', organization: v.organization ?? '',
          phone: v.phone ?? '', email: v.email ?? '', regarding: v.regarding ?? '', message: v.message, forMemberId: v.forMemberId, urgency: v.urgency, respondBy: v.respondBy ?? '', status: v.status,
        };
        if (msg) await api.put(`/api/message-log/${msg.id}`, { ...payload, rev: msg.rev });
        else await api.post('/api/message-log', payload);
        toast(msg ? 'Saved.' : 'Message logged.');
        onSaved();
      }} />
  );
}

function AnswerForm({ msg, onClose, onSaved }: { msg: Msg; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  return (
    <FormModal title={`Mark answered: ${msg.fromName}`} size="narrow" submitLabel="Mark answered" onClose={onClose}
      initial={{ status: 'Responded', responseMethod: msg.channel === 'Email' ? 'Email' : 'Phone call' }}
      fields={[
        { k: 'status', l: 'Outcome', t: 'select', blank: false, o: [['Responded', 'Answered'], ['No response needed', 'No response needed']] },
        { k: 'responseMethod', l: 'How it was answered', t: 'select', o: MESSAGE_RESPONSE_METHODS, when: v => v.status === 'Responded', req: true },
        { k: 'responseNotes', l: 'Notes', t: 'textarea', help: 'What was said or done. Needed if no response is needed, to say why.' },
      ]}
      onSubmit={async v => {
        await api.post(`/api/message-log/${msg.id}/answer`, { status: v.status, responseMethod: v.status === 'Responded' ? v.responseMethod ?? '' : '', responseNotes: v.responseNotes ?? '', rev: msg.rev });
        toast('Marked answered.');
        onSaved();
      }} />
  );
}

function MessageView({ id, admin, owner, onClose, onEdit, onAnswer, onChanged, onDeleted }: {
  id: string; admin: boolean; owner: boolean; onClose: () => void; onEdit: (m: Msg) => void; onAnswer: (m: Msg) => void; onChanged: () => void; onDeleted: () => void;
}) {
  const toast = useToast();
  const d = useLoad(() => api.get<{ message: Msg }>(`/api/message-log/${id}`), [id]);
  const [deleting, setDeleting] = useState(false);
  const m = d.data?.message;
  const isOpen = !!m && OPEN.includes(m.status);
  return (
    <>
      <Modal title={m ? `${m.channel} from ${m.fromName}` : 'Message'} onClose={onClose} footer={<>
        {m && owner && <button type="button" className="btn danger-ghost" onClick={() => setDeleting(true)}>Delete permanently</button>}
        {m && <button type="button" className="btn" onClick={() => onEdit(m)}>{isOpen ? 'Edit' : 'Edit or reopen'}</button>}
        {m && isOpen && <button type="button" className="btn primary" onClick={() => onAnswer(m)}>Mark answered</button>}
        {m && !isOpen && <button type="button" className="btn primary" onClick={onClose}>Close</button>}
      </>}>
        <Loaded state={d}>{({ message: x }) => (
          <>
            <DefList items={[
              ['Status', <Status s={x.status} />], ['Came in', `${fmtDateTime(x.receivedAt)} · ${x.channel}`],
              ['From', x.fromName], ['Who they are', x.fromType], ['Organization', x.organization], ['Phone', x.phone], ['Email', x.email && <a href={`mailto:${x.email}`}>{x.email}</a>],
              ['Regarding', x.regarding], ['For', x.forName ?? ''], ['Urgency', x.urgency], ['Answer by', x.respondBy ? fmtDate(x.respondBy) : ''],
              ['Logged by', `${x.createdByName ?? ''} · ${fmtDateTime(x.createdAt)}`],
            ]} />
            <h4>Message</h4>
            <p style={{ whiteSpace: 'pre-wrap' }}>{x.message}</p>
            {!OPEN.includes(x.status) && <>
              <h4>{x.status === 'Responded' ? 'Answer' : 'No response needed'}</h4>
              <DefList items={[
                ...(x.responseMethod ? [['How', x.responseMethod] as [string, string]] : []),
                ['By', `${x.respondedByName ?? ''}${x.respondedAt ? ` · ${fmtDateTime(x.respondedAt)}` : ''}`],
                ['Notes', x.responseNotes && <span style={{ whiteSpace: 'pre-wrap' }}>{x.responseNotes}</span>],
              ]} />
            </>}
          </>
        )}</Loaded>
      </Modal>
      {deleting && m && <Confirm title="Delete this message?" label="Delete message" onClose={() => setDeleting(false)}
        text={<p>This removes the message from {m.fromName} for everyone. It can’t be undone. Only delete messages logged by mistake.</p>}
        onConfirm={async () => { await api.del(`/api/message-log/${m.id}`); toast('Deleted.'); onChanged(); onDeleted(); }} />}
    </>
  );
}
