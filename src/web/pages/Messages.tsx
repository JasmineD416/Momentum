import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { fmtDate } from '../format';
import { go, href } from '../router';
import { pickName, useSession } from '../session';
import { Confirm, FormModal, Modal, useLoad, useToast } from '../ui';

type Person = { id: string; name: string; active: boolean };
type Chat = {
  id: string; kind: 'direct' | 'channel'; name: string; about: string; private: number; createdBy: string; archived: number; lastMessageAt: string | null;
  rev: number; lastReadId: number; unread: number; lastBody: string | null; lastFrom: string | null; members: Person[]; canManage: boolean;
};
type OpenChannel = { id: string; name: string; about: string; memberCount: number };
type FileMeta = { id: string; fileName: string; contentType: string; size: number };
type Msg = { id: number; memberId: string | null; memberName: string | null; body: string; createdAt: string; editedAt: string | null; deletedAt: string | null; ver: number; files: FileMeta[] };

const MAX_MB = 20;
/** Tells the menu count to refresh straight away. */
export const chatChanged = () => window.dispatchEvent(new Event('momentum:chat'));
export const chatTitle = (c: Pick<Chat, 'kind' | 'name' | 'members'>, myId: string) =>
  c.kind === 'channel' ? `# ${c.name}` : c.members.filter(p => p.id !== myId).map(p => p.name).join(', ') || 'Just you';
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' });
const dayOf = (iso: string) => new Date(iso).toLocaleDateString('en-CA');
const sizeOf = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Plain text with web links made clickable. */
function Linked({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>"]+)/g);
  return <>{parts.map((p, i) => (i % 2 ? <a key={i} href={p} target="_blank" rel="noopener noreferrer">{p}</a> : <Fragment key={i}>{p}</Fragment>))}</>;
}

export function Messages({ chatId }: { chatId?: string }) {
  const { me, members } = useSession();
  const toast = useToast();
  const list = useLoad(() => api.get<{ chats: Chat[]; openChannels: OpenChannel[] }>('/api/chat'), []);
  const [modal, setModal] = useState<'direct' | 'channel' | 'browse' | null>(null);
  const [notify, setNotify] = useState(() => ('Notification' in window ? Notification.permission : 'denied'));

  // Keep the list fresh (new conversations, unread counts) while the page is open.
  useEffect(() => {
    const t = setInterval(() => list.reload(), 10_000);
    window.addEventListener('momentum:chat', list.reload);
    return () => { clearInterval(t); window.removeEventListener('momentum:chat', list.reload); };
  }, []);

  const chats = list.data?.chats ?? [];
  const current = chats.find(c => c.id === chatId);
  const preview = !current ? list.data?.openChannels.find(c => c.id === chatId) : undefined;
  const others: [string, string][] = members.filter(m => m.active && m.id !== me.id).map(m => [m.id, pickName(m)] as [string, string]).sort((a, b) => a[1].localeCompare(b[1]));
  const channels = chats.filter(c => c.kind === 'channel' && !c.archived), directs = chats.filter(c => c.kind === 'direct'), archived = chats.filter(c => c.kind === 'channel' && c.archived);

  const row = (c: Chat) => (
    <a key={c.id} href={href(`messages/${c.id}`)} className={`chat-row${c.id === chatId ? ' on' : ''}${c.unread ? ' unread' : ''}`}>
      <span className="chat-name">{c.kind === 'channel' && c.private ? '🔒 ' : ''}{chatTitle(c, me.id)}</span>
      {c.unread > 0 && <span className="nav-badge">{c.unread}</span>}
      {c.lastBody !== null && <span className="chat-last">{c.lastFrom ? `${c.lastFrom.split(' ')[0]}: ` : ''}{c.lastBody || 'Sent a file'}</span>}
    </a>
  );

  return (
    <>
      <div className={`chat-shell${chatId ? ' has-chat' : ''}`}>
        <aside className="chat-list" aria-label="Conversations">
          <div className="chat-list-head">
            <h2>Direct messages</h2>
            <div className="row">
              <button className="btn sm primary" onClick={() => setModal('direct')}>New message</button>
              <button className="btn sm" onClick={() => setModal('channel')}>New channel</button>
            </div>
          </div>
          {notify === 'default' && <button className="btn sm accent chat-notify" onClick={async () => { setNotify(await Notification.requestPermission()); }}>Turn on desktop alerts</button>}
          <div className="navsub">Channels</div>
          {channels.map(row)}
          {!!list.data?.openChannels.length && <button className="linklike chat-browse" onClick={() => setModal('browse')}>Browse {list.data.openChannels.length} more channel{list.data.openChannels.length === 1 ? '' : 's'}</button>}
          {!channels.length && !list.data?.openChannels.length && <p className="muted chat-empty">No channels yet.</p>}
          <div className="navsub">Direct messages</div>
          {directs.map(row)}
          {!directs.length && <p className="muted chat-empty">Select New message to start one.</p>}
          {!!archived.length && <><div className="navsub">Archived channels</div>{archived.map(row)}</>}
        </aside>
        <section className="chat-pane">
          {current ? <ChatView key={current.id} chat={current} onChanged={list.reload} />
            : preview ? <ChannelPreview key={preview.id} channel={preview} onJoined={list.reload} />
            : chatId && list.loading ? <p className="muted chat-empty">Loading…</p>
            : <div className="chat-welcome"><h2>Momentum messages</h2><p className="muted">Message a colleague, a small group, or a channel. Only the people in a conversation can read it.</p>
                <p className="muted">{chatId ? 'That conversation isn’t available to you.' : 'Choose a conversation on the left, or start a new one.'}</p></div>}
        </section>
      </div>

      {modal === 'direct' && <FormModal title="New message" size="narrow" submitLabel="Open conversation" onClose={() => setModal(null)}
        fields={[{ k: 'memberIds', l: 'To', t: 'multi', o: others, req: true, help: 'Choose one person, or up to 8 for a group conversation.' }]}
        onSubmit={async v => { const { id } = await api.post<{ id: string }>('/api/chat/direct', { memberIds: v.memberIds }); list.reload(); go(`messages/${id}`); }} />}
      {modal === 'channel' && <FormModal title="New channel" submitLabel="Start channel" onClose={() => setModal(null)} initial={{ private: false, memberIds: [] }}
        note="Channels aren’t tied to a division. Keep JD Law client details to private channels with the right people."
        fields={[
          { k: 'name', l: 'Name', req: true, full: true, help: 'For example "Office" or "Fall campaign".' },
          { k: 'about', l: 'What it’s for', full: true },
          { k: 'private', l: 'Who can join', t: 'check', cl: 'Private: only people who are added can see it', full: true },
          { k: 'memberIds', l: 'Add people', t: 'multi', o: others, help: 'You’re added automatically. In an open channel, anyone can also join later.' },
        ]}
        onSubmit={async v => {
          const { id } = await api.post<{ id: string }>('/api/chat/channels', { name: v.name, about: v.about ?? '', private: !!v.private, memberIds: v.memberIds ?? [] });
          toast('Channel started.'); list.reload(); go(`messages/${id}`);
        }} />}
      {modal === 'browse' && <Modal title="Open channels" size="narrow" onClose={() => setModal(null)}>
        <ul className="tl">{list.data?.openChannels.map(c => (
          <li key={c.id}><div><a href={href(`messages/${c.id}`)} onClick={() => setModal(null)}><strong># {c.name}</strong></a></div>
            <div className="m">{c.about || 'No description'} · {c.memberCount} {c.memberCount === 1 ? 'person' : 'people'}</div></li>
        ))}</ul>
      </Modal>}
    </>
  );
}

function ChannelPreview({ channel, onJoined }: { channel: OpenChannel; onJoined: () => void }) {
  const toast = useToast();
  return (
    <>
      <header className="chat-head"><a className="chat-back" href={href('messages')} aria-label="Back to conversations">‹</a><div><h2># {channel.name}</h2><div className="muted">{channel.about}</div></div></header>
      <MessageList chatId={channel.id} myId="" canPost={false} />
      <div className="chat-join"><span className="muted">You’re looking at an open channel.</span>
        <button className="btn primary" onClick={async () => { try { await api.post(`/api/chat/channels/${channel.id}/join`); onJoined(); chatChanged(); } catch (e) { toast((e as Error).message); } }}>Join channel</button></div>
    </>
  );
}

function ChatView({ chat, onChanged }: { chat: Chat; onChanged: () => void }) {
  const { me, members } = useSession();
  const toast = useToast();
  const [people, setPeople] = useState(false);
  const [settings, setSettings] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const title = chatTitle(chat, me.id);
  const canPost = !chat.archived;
  return (
    <>
      <header className="chat-head">
        <a className="chat-back" href={href('messages')} aria-label="Back to conversations">‹</a>
        <div style={{ minWidth: 0 }}>
          <h2>{chat.kind === 'channel' && chat.private ? '🔒 ' : ''}{title}</h2>
          <div className="muted chat-sub">{chat.kind === 'channel' ? <>{chat.about || (chat.private ? 'Private channel' : 'Open channel')}{chat.archived ? ' · Archived' : ''}</> : chat.members.length > 2 ? `${chat.members.length} people` : 'Direct message'}</div>
        </div>
        <div className="row" style={{ marginLeft: 'auto' }}>
          {chat.kind === 'channel' && <button className="btn sm" onClick={() => setPeople(true)}>People ({chat.members.length})</button>}
          {chat.canManage && <button className="btn sm" onClick={() => setSettings(true)}>Settings</button>}
        </div>
      </header>
      <MessageList chatId={chat.id} myId={me.id} canPost={canPost} onActivity={onChanged} />

      {people && <Modal title={`People in # ${chat.name}`} size="narrow" onClose={() => setPeople(false)}>
        <ul className="tl">{chat.members.map(p => (
          <li key={p.id}><div className="row" style={{ justifyContent: 'space-between' }}><strong>{p.name}{p.id === me.id ? ' (you)' : ''}{!p.active ? ' · no longer has access' : ''}</strong>
            {p.id === me.id ? <button className="btn sm" onClick={() => { setPeople(false); setLeaving(true); }}>Leave</button>
              : chat.canManage && <button className="btn sm" onClick={async () => { try { await api.post(`/api/chat/channels/${chat.id}/members/${p.id}/remove`); onChanged(); } catch (e) { toast((e as Error).message); } }}>Remove</button>}</div></li>
        ))}</ul>
        {!chat.archived && <AddPeople chat={chat} options={members.filter(m => m.active && !chat.members.some(p => p.id === m.id)).map(m => [m.id, pickName(m)] as [string, string])} onDone={onChanged} />}
      </Modal>}
      {settings && <FormModal title={`Channel settings`} size="narrow" onClose={() => setSettings(false)}
        initial={{ name: chat.name, about: chat.about, private: !!chat.private, archived: !!chat.archived }}
        fields={[
          { k: 'name', l: 'Name', req: true, full: true }, { k: 'about', l: 'What it’s for', full: true },
          { k: 'private', l: 'Who can join', t: 'check', cl: 'Private: only people who are added', full: true },
          { k: 'archived', l: 'Archive', t: 'check', cl: 'Archived: kept for reading, no new messages', full: true },
        ]}
        onSubmit={async v => { await api.patch(`/api/chat/channels/${chat.id}`, { name: v.name, about: v.about ?? '', private: !!v.private, archived: !!v.archived, rev: chat.rev }); toast('Channel saved.'); onChanged(); }} />}
      {leaving && <Confirm title="Leave this channel?" label="Leave" onClose={() => setLeaving(false)}
        text={chat.private ? 'It’s private, so someone in it will need to add you back.' : 'You can join again at any time.'}
        onConfirm={async () => { await api.post(`/api/chat/channels/${chat.id}/members/${me.id}/remove`); chatChanged(); go('messages'); onChanged(); }} />}
    </>
  );
}

function AddPeople({ chat, options, onDone }: { chat: Chat; options: [string, string][]; onDone: () => void }) {
  const toast = useToast();
  const [pick, setPick] = useState('');
  if (!options.length) return null;
  return (
    <div className="row" style={{ marginTop: 12 }}>
      <select value={pick} onChange={e => setPick(e.target.value)} aria-label="Person to add"><option value="">Add someone…</option>{options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>
      <button className="btn sm primary" disabled={!pick} onClick={async () => { try { await api.post(`/api/chat/channels/${chat.id}/members`, { memberIds: [pick] }); setPick(''); onDone(); } catch (e) { toast((e as Error).message); } }}>Add</button>
    </div>
  );
}

/** The messages, kept up to date every few seconds, and the box for writing new ones. */
function MessageList({ chatId, myId, canPost, onActivity }: { chatId: string; myId: string; canPost: boolean; onActivity?: () => void }) {
  const toast = useToast();
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [more, setMore] = useState(false);
  const [ready, setReady] = useState(false);
  const [editing, setEditing] = useState<Msg | null>(null);
  const [removing, setRemoving] = useState<Msg | null>(null);
  const ver = useRef(0), readUpTo = useRef(0), box = useRef<HTMLDivElement>(null), stick = useRef(true);

  const merge = (incoming: Msg[]) => setMsgs(cur => {
    const map = new Map(cur.map(m => [m.id, m]));
    for (const m of incoming) map.set(m.id, m);
    return [...map.values()].sort((a, b) => a.id - b.id);
  });
  const markRead = (list: Msg[]) => {
    const last = list.length ? list[list.length - 1].id : 0;
    if (!myId || !last || last <= readUpTo.current || document.visibilityState !== 'visible') return;
    readUpTo.current = last;
    api.post(`/api/chat/${chatId}/read`, { lastId: last }).then(() => { chatChanged(); onActivity?.(); }, () => undefined);
  };

  useEffect(() => {
    let live = true;
    api.get<{ messages: Msg[]; ver: number; more: boolean; lastReadId: number }>(`/api/chat/${chatId}/messages`).then(d => {
      if (!live) return;
      ver.current = d.ver; readUpTo.current = d.lastReadId; setMsgs(d.messages); setMore(d.more); setReady(true);
    }, e => toast((e as Error).message));
    const poll = setInterval(async () => {
      try {
        const d = await api.get<{ messages: Msg[]; ver: number }>(`/api/chat/${chatId}/messages?after=${ver.current}`);
        if (live && d.messages.length) { ver.current = Math.max(ver.current, d.ver); merge(d.messages); }
      } catch { /* try again next time */ }
    }, 4000);
    return () => { live = false; clearInterval(poll); };
  }, [chatId]);

  // Stay at the newest message unless the person has scrolled up to read; count what's on screen as read.
  useEffect(() => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
    markRead(msgs);
  }, [msgs]);
  useEffect(() => {
    const on = () => markRead(msgs);
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, [msgs]);

  const refresh = async () => {
    const d = await api.get<{ messages: Msg[]; ver: number }>(`/api/chat/${chatId}/messages?after=${ver.current}`);
    ver.current = Math.max(ver.current, d.ver); stick.current = true; merge(d.messages); onActivity?.();
  };
  const older = async () => {
    const el = box.current, h = el?.scrollHeight ?? 0;
    const d = await api.get<{ messages: Msg[]; more: boolean }>(`/api/chat/${chatId}/messages?before=${msgs[0]?.id ?? 0}`);
    stick.current = false; merge(d.messages); setMore(d.more);
    requestAnimationFrame(() => { if (el) el.scrollTop = el.scrollHeight - h; });
  };

  let lastDay = '', lastFrom: string | null = null, lastAt = 0;
  const items: ReactNode[] = [];
  for (const m of msgs) {
    const day = dayOf(m.createdAt), at = new Date(m.createdAt).getTime();
    if (day !== lastDay) { items.push(<div key={`d${day}`} className="chat-day"><span>{fmtDate(day)}</span></div>); lastFrom = null; }
    const showHead = m.memberId !== lastFrom || at - lastAt > 5 * 60_000;
    lastDay = day; lastFrom = m.memberId; lastAt = at;
    const mine = m.memberId === myId;
    items.push(
      <div key={m.id} className={`msg${showHead ? ' head' : ''}${mine ? ' mine' : ''}`}>
        {showHead && <div className="msg-meta"><strong>{m.memberName ?? 'Former member'}</strong> <span className="muted">{timeOf(m.createdAt)}</span></div>}
        {m.deletedAt ? <div className="msg-body muted"><em>Message removed</em></div> : <>
          {m.body && <div className="msg-body"><Linked text={m.body} />{m.editedAt && <span className="muted msg-edited"> (edited)</span>}</div>}
          {m.files.map(f => {
            const url = `/api/chat/${chatId}/files/${f.id}`;
            return /^image\/(png|jpeg|gif|webp)$/.test(f.contentType)
              ? <a key={f.id} href={url} target="_blank" rel="noopener noreferrer" className="msg-img"><img src={url} alt={f.fileName} loading="lazy" /></a>
              : <a key={f.id} href={url} target="_blank" rel="noopener noreferrer" className="msg-file">📄 {f.fileName} <span className="muted">{sizeOf(f.size)}</span></a>;
          })}
          {mine && canPost && <span className="msg-acts">{m.body && <button className="linklike" onClick={() => setEditing(m)}>Edit</button>}<button className="linklike" onClick={() => setRemoving(m)}>Remove</button></span>}
        </>}
      </div>,
    );
  }

  return (
    <>
      <div className="chat-msgs" ref={box} onScroll={e => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
        {more && <div style={{ textAlign: 'center' }}><button className="btn sm" onClick={older}>Show earlier messages</button></div>}
        {ready && !msgs.length && <p className="muted chat-empty">No messages yet. Say hello.</p>}
        {items}
      </div>
      {canPost && myId && <Composer chatId={chatId} onSent={refresh} />}
      {!canPost && myId && <div className="chat-join muted">This channel is archived. You can read it, but new messages can’t be posted.</div>}

      {editing && <FormModal title="Edit message" size="narrow" onClose={() => setEditing(null)} initial={{ body: editing.body }}
        fields={[{ k: 'body', l: 'Message', t: 'textarea', rows: 5, req: true }]}
        onSubmit={async v => { await api.patch(`/api/chat/${chatId}/messages/${editing.id}`, { body: v.body }); await refresh(); }} />}
      {removing && <Confirm title="Remove this message?" label="Remove" onClose={() => setRemoving(null)}
        text="Everyone in the conversation will see “Message removed” in its place."
        onConfirm={async () => { await api.post(`/api/chat/${chatId}/messages/${removing.id}/remove`); await refresh(); }} />}
    </>
  );
}

function Composer({ chatId, onSent }: { chatId: string; onSent: () => Promise<void> }) {
  const toast = useToast();
  const key = `momentum:draft:${chatId}`;
  const [text, setText] = useState(() => { try { return sessionStorage.getItem(key) ?? ''; } catch { return ''; } });
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => { try { if (text) sessionStorage.setItem(key, text); else sessionStorage.removeItem(key); } catch { /* ignore */ } }, [text]);

  const send = async () => {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    // Clear the saved draft straight away, so it can't come back if the person moves on before the send finishes.
    try { sessionStorage.removeItem(key); } catch { /* ignore */ }
    try { await api.post(`/api/chat/${chatId}/messages`, { body }); setText(''); await onSent(); }
    catch (e) { toast((e as Error).message); try { sessionStorage.setItem(key, text); } catch { /* ignore */ } }
    setBusy(false);
  };
  const attach = async (f?: File) => {
    if (!f) return;
    if (f.size > MAX_MB * 1024 * 1024) { toast(`Files can be up to ${MAX_MB} MB.`); return; }
    setBusy(true);
    try { await api.upload(`/api/chat/${chatId}/files`, f); await onSent(); }
    catch (e) { toast((e as Error).message); }
    setBusy(false);
    if (file.current) file.current.value = '';
  };
  return (
    <form className="chat-compose" onSubmit={e => { e.preventDefault(); void send(); }}>
      <button type="button" className="btn" title="Attach a file (up to 20 MB)" disabled={busy} onClick={() => file.current?.click()}>Attach</button>
      <input ref={file} type="file" hidden onChange={e => void attach(e.target.files?.[0])} />
      <textarea rows={2} value={text} placeholder="Write a message. Enter sends; Shift+Enter starts a new line." aria-label="Message"
        onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
      <button type="submit" className="btn primary" disabled={busy || !text.trim()}>Send</button>
    </form>
  );
}
