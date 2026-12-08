import { useState } from 'react';
import { api } from '../api';
import { businessToday, fmtDateTime, fmtMonth } from '../format';
import { href } from '../router';
import { hasDiv, useSession } from '../session';
import { FormModal, Loaded, Modal, PageHead, useLoad, useToast, type Field, type Values } from '../ui';

type Item = { date: string; kind: string; title: string; detail: string; link: string; category: string; entryId?: string };
type Entry = {
  id: string; category: string; title: string; startDate: string; endDate: string; startTime: string; notes: string; memberId: string | null; memberName: string | null;
  createdBy: string; createdByName: string; createdAt: string; updatedByName: string | null; updatedAt: string; rev: number; canEdit: boolean;
};

/** Each category has its own colour; the chip also starts with its category, so colour is never the only cue. */
const CATEGORIES: { k: string; label: string; cls: string; c: string }[] = [
  { k: 'Marketing', label: 'Marketing', cls: 'mk', c: 'var(--violet)' },
  { k: 'Firm announcement', label: 'Firm announcement', cls: 'ann', c: '#2463b5' },
  { k: 'Staff off work', label: 'Staff off work', cls: 'off', c: '#2e8b57' },
  { k: 'Urgent legal reminder', label: 'Urgent legal reminder', cls: 'legal', c: '#c62828' },
  { k: 'PNC meeting', label: 'PNC meeting', cls: 'pncm', c: '#00838f' },
  { k: 'Statutory holiday', label: 'Canadian statutory holiday', cls: 'hol', c: 'repeating-linear-gradient(135deg, #d52b1e 0 3px, #fff 3px 6px)' },
  { k: 'US holiday', label: 'US federal holiday', cls: 'ushol', c: 'repeating-linear-gradient(135deg, #b22234 0 2px, #fff 2px 4px, #3c3b6e 4px 6px, #fff 6px 8px)' },
  { k: 'Work', label: 'Work deadline', cls: 'work', c: '#111' },
  { k: 'Firm', label: 'JD&Co PNC follow-up', cls: 'firm', c: 'var(--warn)' },
  { k: 'General', label: 'General', cls: 'gen', c: '#8a8590' },
];
const cat = (k: string) => CATEGORIES.find(x => x.k === k) ?? CATEGORIES[CATEGORIES.length - 1];
const shift = (ym: string, n: number) => { const d = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const ENTRY_HELP: Record<string, string> = {
  'Marketing': 'Shown to all staff in the Marketing colour.',
  'Firm announcement': 'Shown to all staff. Administrators only.',
  'Staff off work': 'Who is away and when. Don’t record the reason (for example, medical details).',
  'Urgent legal reminder': 'Shown only to JD&Co Law Firm staff, and in their Attention Centre from two days before. Use a matter code, not client names.',
  'PNC meeting': 'Shown only to JD&Co Law Firm staff. Meetings saved on a PNC (its meeting date) appear here automatically; add one here for anything else.',
  'General': 'Shown to all staff.',
};

export function TeamCalendar() {
  const { me, members } = useSession();
  const toast = useToast();
  const today = businessToday();
  const [month, setMonth] = useState(today.slice(0, 7));
  const [firm, setFirm] = useState(false);
  const [hidden, setHidden] = useState<string[]>([]);
  const [adding, setAdding] = useState<Values | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<Entry | null>(null);
  const cal = useLoad(() => api.get<{ items: Item[]; canAdd: string[] }>(`/api/calendar?month=${month}${firm ? '&includeFirm=1' : ''}`), [month, firm]);
  // Sunday-first grid covering the whole month.
  const first = new Date(month + '-01T00:00:00Z');
  const lead = first.getUTCDay();
  const start = new Date(first.getTime() - lead * 86400000);
  const days = Array.from({ length: 42 }, (_, i) => new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10));
  const weeks = days.slice(35).every(d => d.slice(0, 7) !== month) ? days.slice(0, 35) : days;
  const canAdd = cal.data?.canAdd ?? [];
  const admin = me.role === 'Owner' || me.role === 'Administrator';

  const fields = (cats: string[]): Field[] => [
    { k: 'category', l: 'What is it? (sets the colour)', t: 'swatch', o: cats, req: true, colors: Object.fromEntries(CATEGORIES.map(x => [x.k, x.c])) },
    { k: 'title', l: 'Title', req: true, full: true },
    { k: 'memberId', l: 'Who is off', t: 'select', blank: false, o: (admin ? members.filter(x => x.active) : members.filter(x => x.id === me.id)).map(x => [x.id, x.name] as [string, string]), when: v => v.category === 'Staff off work' },
    { k: 'startDate', l: 'Date (or first day)', t: 'date', req: true },
    { k: 'endDate', l: 'Last day', t: 'date', help: 'Leave blank for a single day.' },
    { k: 'startTime', l: 'Time (optional)', help: 'New York time, like 09:30. Leave blank for all day.' },
    { k: 'notes', l: 'Notes', t: 'textarea', rows: 2 },
  ];
  const payload = (v: Values) => ({ category: v.category, title: v.title, startDate: v.startDate, endDate: v.endDate || '', startTime: (v.startTime || '').trim(),
    notes: v.notes || '', memberId: v.category === 'Staff off work' ? v.memberId || me.id : null });

  return (
    <>
      <PageHead title="Team calendar" sub="Add entries with + Add entry or the + on any day, and choose what each one is for: that sets its colour. Momentum also adds Canadian statutory and US federal holidays, work deadlines, campaign dates, marketing follow-ups and, for JD&Co staff, PNC meetings. Nothing here syncs with an outside calendar."
        actions={canAdd.length > 0 && <button className="btn primary" onClick={() => setAdding({ category: canAdd.includes('General') ? 'General' : canAdd[0], startDate: today, memberId: me.id })}>+ Add entry</button>} />
      <div className="toolbar">
        <button className="btn sm" onClick={() => setMonth(shift(month, -1))} aria-label="Previous month">‹</button>
        <strong style={{ minWidth: 150, textAlign: 'center' }}>{fmtMonth(month)}</strong>
        <button className="btn sm" onClick={() => setMonth(shift(month, 1))} aria-label="Next month">›</button>
        <button className="btn sm ghost" onClick={() => setMonth(today.slice(0, 7))}>Today</button>
        {hasDiv(me, 'jdco') && <label className="chk"><input type="checkbox" checked={firm} onChange={e => setFirm(e.target.checked)} /> Include JD&amp;Co PNC dates</label>}
      </div>
      <Loaded state={cal}>{d => {
        const shown = CATEGORIES.filter(x => d.items.some(i => i.category === x.k) || ['Statutory holiday', 'US holiday', 'Marketing', 'Firm announcement', 'Staff off work', 'General'].includes(x.k) || (['Urgent legal reminder', 'PNC meeting'].includes(x.k) && hasDiv(me, 'jdco')));
        return (
          <>
            <div className="legend cal-legend" role="group" aria-label="Show or hide categories">
              {shown.map(x => (
                <label key={x.k} className="chk" style={{ '--c': x.c } as never}>
                  <input type="checkbox" checked={!hidden.includes(x.k)} onChange={e => setHidden(h => e.target.checked ? h.filter(y => y !== x.k) : [...h, x.k])} />
                  <span>{x.label}</span>
                </label>
              ))}
            </div>
            <div className="cal"><div className="cal-grid">
              {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(x => <div key={x} className="dow">{x}</div>)}
              {weeks.map(day => (
                <div key={day} className={`day${day.slice(0, 7) !== month ? ' out' : ''}${day === today ? ' today' : ''}`}>
                  <span className="n">{Number(day.slice(8))}</span>
                  {canAdd.length > 0 && <button className="day-add" aria-label={`Add to ${day}`} title="Add to this day" onClick={() => setAdding({ category: canAdd.includes('General') ? 'General' : canAdd[0], startDate: day, memberId: me.id })}>+</button>}
                  {d.items.filter(i => i.date === day && !hidden.includes(i.category)).map((i, n) => {
                    const c = cat(i.category), tip = `${i.kind}: ${i.title}${i.detail ? ` · ${i.detail}` : ''}`;
                    const label = <span>{i.kind === 'Work' ? '' : `${i.kind}: `}{i.title}</span>;
                    return i.entryId
                      ? <button key={n} className={`chip ${c.cls}`} title={tip} onClick={() => setOpen(i.entryId!)}>{label}</button>
                      : i.link ? <a key={n} className={`chip ${c.cls}`} href={href(i.link)} title={tip}>{label}</a>
                      : <span key={n} className={`chip ${c.cls}`} title={tip}>{label}</span>;
                  })}
                </div>
              ))}
            </div></div>
            {firm && <p className="muted" style={{ fontSize: 12 }}>JD&amp;Co limitation and notice dates are entered by staff; verify them before relying on them.</p>}
          </>
        );
      }}</Loaded>

      {adding && <FormModal title="Add to calendar" fields={fields(canAdd)} initial={adding} submitLabel="Add"
        live={v => <p className="note" style={{ marginTop: 0 }}>{ENTRY_HELP[v.category] ?? ''}</p>}
        onClose={() => setAdding(null)}
        onSubmit={async v => { await api.post('/api/calendar/entries', payload(v)); toast('Added to the calendar.'); cal.reload(); }} />}

      {open && !editing && <EntryView id={open} onClose={() => setOpen(null)} onEdit={e => setEditing(e)} onChange={() => { setOpen(null); cal.reload(); }} />}

      {editing && <FormModal title="Change calendar entry" size=""
        fields={fields(Array.from(new Set([editing.category, ...canAdd])))}
        initial={{ category: editing.category, title: editing.title, startDate: editing.startDate, endDate: editing.endDate === editing.startDate ? '' : editing.endDate, startTime: editing.startTime, notes: editing.notes, memberId: editing.memberId ?? me.id }}
        live={v => <p className="note" style={{ marginTop: 0 }}>{ENTRY_HELP[v.category] ?? ''}</p>}
        onClose={() => { setEditing(null); setOpen(null); }}
        onSubmit={async v => { await api.put(`/api/calendar/entries/${editing.id}`, { ...payload(v), rev: editing.rev }); toast('Saved.'); cal.reload(); }} />}
    </>
  );
}

function EntryView({ id, onClose, onEdit, onChange }: { id: string; onClose: () => void; onEdit: (e: Entry) => void; onChange: () => void }) {
  const toast = useToast();
  const d = useLoad(() => api.get<{ entry: Entry }>(`/api/calendar/entries/${id}`), [id]);
  const e = d.data?.entry;
  const remove = async () => {
    if (!e || !confirm('Remove this calendar entry?')) return;
    try { await api.del(`/api/calendar/entries/${e.id}`); toast('Removed.'); onChange(); } catch (x) { toast((x as Error).message); }
  };
  return (
    <Modal title={e ? e.title : 'Calendar entry'} onClose={onClose} size="narrow" footer={<>
      {e?.canEdit && <button type="button" className="btn ghost" onClick={remove}>Remove</button>}
      {e?.canEdit && <button type="button" className="btn" onClick={() => onEdit(e)}>Change</button>}
      <button type="button" className="btn primary" onClick={onClose}>Close</button>
    </>}>
      <Loaded state={d}>{({ entry: x }) => (
        <dl className="kv">
          <dt>Category</dt><dd><span className={`chip ${cat(x.category).cls}`} style={{ display: 'inline-block' }}>{x.category}</span></dd>
          {x.memberName && <><dt>Who</dt><dd>{x.memberName}</dd></>}
          <dt>When</dt><dd>{x.startDate === x.endDate ? x.startDate : `${x.startDate} to ${x.endDate}`}{x.startTime ? ` at ${x.startTime}` : ''}</dd>
          {x.notes && <><dt>Notes</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{x.notes}</dd></>}
          <dt>Added by</dt><dd>{x.createdByName} · {fmtDateTime(x.createdAt)}</dd>
          {x.updatedAt !== x.createdAt && x.updatedByName && <><dt>Last changed</dt><dd>{x.updatedByName} · {fmtDateTime(x.updatedAt)}</dd></>}
        </dl>
      )}</Loaded>
    </Modal>
  );
}
