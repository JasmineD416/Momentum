import { useEffect, useState } from 'react';
import { api } from './api';
import { Modal } from './ui';

type Setup = { ready: boolean; myCell: string; lines: { key: string; label: string }[] };
type Status = { status: string; error: string; talkSeconds: number | null; ended: boolean };

const pretty = (n: string) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(n); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : n; };
const mins = (s: number | null) => (!s ? '' : s < 60 ? ` (${s} sec)` : ` (${Math.round(s / 60)} min)`);

/**
 * "Call": Twilio rings the staff member's own cell; they answer, press 1, and Twilio connects them to `to`, showing the
 * firm's number. The window follows the call until it ends. `pncId`/`clientId` put the call on that record's history.
 */
export function CallButton({ to = '', pncId, clientId, label = 'Call', className = 'btn sm', onEnded }: {
  to?: string; pncId?: string | null; clientId?: string | null; label?: string; className?: string; onEnded?: () => void;
}) {
  const [open, setOpen] = useState(false), [setup, setSetup] = useState<Setup | null>(null), [number, setNumber] = useState(to), [line, setLine] = useState('ontario');
  const [id, setId] = useState(''), [st, setSt] = useState<Status | null>(null), [err, setErr] = useState(''), [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!id || st?.ended) return;
    const t = setInterval(async () => {
      try { const s = await api.get<Status>(`/api/phone/outbound/${id}`); setSt(s); if (s.ended) onEnded?.(); } catch { /* keep trying */ }
    }, 2000);
    return () => clearInterval(t);
  }, [id, st?.ended]);

  const start = async () => {
    setOpen(true); setId(''); setSt(null); setErr(''); setNumber(to);
    try { setSetup(await api.get<Setup>('/api/phone/outbound/setup')); } catch (e) { setErr((e as Error).message); }
  };
  const place = async () => {
    setBusy(true); setErr('');
    try { const r = await api.post<{ id: string }>('/api/phone/outbound', { to: number, line, pncId: pncId ?? null, clientId: clientId ?? null }); setId(r.id); setSt({ status: 'calling-you', error: '', talkSeconds: null, ended: false }); }
    catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };

  const text: Record<string, string> = {
    'calling-you': `Ringing your cell${setup?.myCell ? ` (${pretty(setup.myCell)})` : ''}. Answer it, then press 1.`,
    'calling-them': `Calling ${pretty(number)}…`,
    connected: 'Connected. Talk on your cell; hang up there when you’re done.',
    ended: `Call ended${mins(st?.talkSeconds ?? null)}.`,
    'no-answer': 'No answer.',
    busy: 'The line was busy.',
    'you-missed': 'You didn’t answer or press 1, so the call wasn’t placed.',
    failed: st?.error || 'The call couldn’t be placed.',
  };

  return (
    <>
      <button type="button" className={className} onClick={start}>{label}</button>
      {open && <Modal title="Make a call" size="narrow" onClose={() => setOpen(false)} footer={<>
        <button type="button" className="btn ghost" onClick={() => setOpen(false)}>{id ? 'Close' : 'Cancel'}</button>
        {!id && setup?.ready && setup.myCell && <button type="button" className="btn primary" disabled={busy || !number.trim()} onClick={place}>{busy ? 'Starting…' : 'Ring my cell'}</button>}
      </>}>
        {!setup && !err && <p style={{ marginTop: 0 }}>Loading…</p>}
        {setup && !setup.ready && <p style={{ marginTop: 0 }}>Calling needs Twilio to be set up first. An administrator can check Phone settings › Connection to the phone company.</p>}
        {setup?.ready && !setup.myCell && <p style={{ marginTop: 0 }}>Momentum doesn’t have your cell number yet. Add your mobile in the Staff directory (Edit my details), then try again.</p>}
        {setup?.ready && setup.myCell && !id && <>
          <div className="fgrid">
            <div className="field full"><label htmlFor="call-to">Number to call</label><input id="call-to" type="tel" value={number} onChange={e => setNumber(e.target.value)} placeholder="(416) 555-0100" autoFocus={!to} /></div>
            <div className="field full"><label htmlFor="call-line">Call from</label><select id="call-line" value={line} onChange={e => setLine(e.target.value)}>{setup.lines.map(l => <option key={l.key} value={l.key}>{l.label}</option>)}</select></div>
          </div>
          <p className="muted" style={{ marginBottom: 0 }}>Momentum rings your cell ({pretty(setup.myCell)}) first. Answer and press 1, and you’re connected. They see the firm’s number, not yours.</p>
        </>}
        {id && st && <p style={{ marginTop: 0 }} role="status" aria-live="polite">{text[st.status] ?? st.status}</p>}
        {err && <p className="err" role="alert" style={{ marginBottom: 0 }}>{err}</p>}
      </Modal>}
    </>
  );
}
