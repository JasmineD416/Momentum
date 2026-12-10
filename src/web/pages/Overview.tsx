import { DIVISIONS } from '../../shared/constants';
import { horoscopeFor, STAR_SIGNS, type StarSign } from '../../shared/horoscope';
import { quoteFor } from '../../shared/quotes';
import { api } from '../api';
import { businessToday, fmtDate, fmtDateTime } from '../format';
import { href } from '../router';
import { hasDiv, useSession } from '../session';
import { Empty, Loaded, PageHead, useLoad, useToast } from '../ui';
import { useState } from 'react';

type Summary = { contacts: Record<string, number>; firm: { clients: number; openMatters: number; activePncs: number } | null };
type AuditRow = { id: string; at: string; actor: string | null; action: string; entity: string; scope: string };

export function Overview() {
  const { me } = useSession();
  const today = businessToday();
  const summary = useLoad(() => api.get<Summary>('/api/summary'), []);
  const audit = useLoad(() => api.get<{ audit: AuditRow[] }>('/api/audit?limit=10'), []);
  const h = new Date().getHours(), greet = h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening';
  return (
    <>
      <PageHead title="Dashboard" sub={`Good ${greet}, ${me.name.split(' ')[0]}. Here’s where things stand on ${fmtDate(today)}.`} />
      <Loaded state={summary}>{s => (
        <>
          {s.firm && (
            <div className="tiles">
              <a className="tile" href={href('clients')}><div className="k">JD&amp;Co clients</div><div className="v">{s.firm.clients}</div></a>
              <a className="tile" href={href('clients')}><div className="k">Open files</div><div className="v">{s.firm.openMatters}</div></a>
              <a className="tile" href={href('pncs')}><div className="k">Active PNCs</div><div className="v">{s.firm.activePncs}</div></a>
            </div>
          )}
          <section className="card"><h3>Your divisions</h3>
            {DIVISIONS.some(d => hasDiv(me, d.id)) ? (
              <div className="tiles" style={{ margin: 0 }}>
                {DIVISIONS.filter(d => hasDiv(me, d.id)).map(d => d.id === 'properties' ? (
                  <a key={d.id} className="tile" href={href('properties')}><div className="k">{d.name}</div><div className="v small">View properties</div></a>
                ) : (
                  <a key={d.id} className="tile" href={href(`contacts/${d.id}`)}><div className="k">{d.name}</div><div className="v small">{s.contacts[d.id] ?? 0} contact{(s.contacts[d.id] ?? 0) === 1 ? '' : 's'}</div></a>
                ))}
              </div>
            ) : <Empty>You don’t have access to any divisions yet. Ask Jasmine to add you.</Empty>}
          </section>
        </>
      )}</Loaded>
      <div className="cols2">
        <section className="card"><h3>Recent activity</h3>
          <Loaded state={audit}>{a => a.audit.length ? (
            <ul className="tl">{a.audit.map(x => <li key={x.id}><div>{x.action}: <strong>{x.entity}</strong></div><div className="m">{x.actor ?? '—'} · {fmtDateTime(x.at)}</div></li>)}</ul>
          ) : <Empty>No activity yet.</Empty>}</Loaded>
        </section>
        <div>
          <section className="card quote-card"><h3>Today’s inspiration</h3><blockquote>{quoteFor(today)}</blockquote><div className="byline">Momentum</div></section>
          <Horoscope today={today} />
        </div>
      </div>
    </>
  );
}

/** Today's horoscope for the person's star sign (chosen in Staff directory › Edit my details), or any sign they pick. Just for fun. */
function Horoscope({ today }: { today: string }) {
  const { me, reloadMe } = useSession();
  const toast = useToast();
  const [sign, setSign] = useState<string>(me.starSign || '');
  const info = STAR_SIGNS.find(x => x.id === sign);
  const h = info ? horoscopeFor(info.id as StarSign, today) : null;
  const save = async () => {
    try { await api.patch('/api/me', { title: me.title, starSign: sign }); toast('Saved as your star sign.'); reloadMe(); }
    catch (e) { toast((e as Error).message); }
  };
  return (
    <section className="card horoscope-card">
      <h3>Today’s horoscope
        <select value={sign} onChange={e => setSign(e.target.value)} aria-label="Star sign">
          <option value="">Choose a sign…</option>
          {STAR_SIGNS.map(x => <option key={x.id} value={x.id}>{x.symbol} {x.name}</option>)}
        </select>
      </h3>
      {info && h ? <>
        <div className="sign">{info.symbol} {info.name} <span className="muted">· {info.dates}</span></div>
        <p>{h.text}</p>
        <div className="muted lucky">Lucky number <strong>{h.luckyNumber}</strong> · Lucky colour <strong>{h.luckyColour}</strong></div>
        {sign !== (me.starSign || '') && <button className="btn sm" style={{ marginTop: 10 }} onClick={save}>Make {info.name} my sign</button>}
      </> : <p className="muted" style={{ margin: 0 }}>Choose your star sign to see today’s horoscope. It’s saved for next time.</p>}
      <div className="muted fine">Just for fun: written by Momentum each day, not by an astrologer.</div>
    </section>
  );
}
