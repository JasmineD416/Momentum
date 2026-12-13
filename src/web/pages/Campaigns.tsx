import { api } from '../api';
import { fmtDate, money } from '../format';
import { href } from '../router';
import { copyText, DataTable, Empty, Loaded, Status, useLoad, useToast } from '../ui';

type Results = {
  contacts: number; opportunities: { open: number; won: number; lost: number }; winRate: number | null; wonValue: Record<string, number>;
  pipeline: Record<string, { count: number; expectedCents: number; weightedCents: number }>; tasks: { total: number; done: number };
  spend: Record<string, number>; remainingCents: number; costPerContactCents: number | null;
};
type Campaign = {
  id: string; name: string; brand: string; ownerId: string; ownerName: string; objective: string; startDate: string; endDate: string; status: string; currency: string; budgetCents: number;
  landingUrl: string; utmSource: string; utmMedium: string; utmCampaign: string; utmContent: string; utmTerm: string; notes: string; trackedUrl: string; results: Results; rev: number;
};

const pct = (n: number | null) => (n === null ? '—' : `${Math.round(n * 100)}%`);

type Linked = {
  contacts: { id: string; name: string; email: string; status: string }[]; opportunities: { id: string; number?: number | null; title: string; pipeline: string; stage: string; currency: string; valueCents: number; probability: number }[];
  tasks: { id: string; number?: number | null; title: string; status: string; dueDate: string }[]; expenses: { id: string; number?: number | null; date: string; provider: string; currency: string; amountCents: number; hstCents: number; state: string }[];
};
/**
 * Results for one campaign, derived only from records staff linked to it: budget and spend, contacts, opportunities,
 * marketing expenses and team work. Shown on the Command Centre's campaign page.
 */
export function CampaignResults({ id }: { id: string }) {
  const toast = useToast();
  const d = useLoad(() => api.get<{ campaign: Campaign; linked: Linked }>(`/api/marketing/campaigns/${id}`), [id]);
  return (
    <Loaded state={d}>{({ campaign: c, linked }) => {
      const r = c.results, others = Object.keys(r.spend).filter(x => x !== c.currency);
      return (
        <>
          <div className="tiles">
            <div className="tile"><div className="k">Budget incl. tax</div><div className="v small">{money(c.budgetCents, c.currency)}</div></div>
            <div className="tile"><div className="k">Spent incl. HST ({c.currency})</div><div className="v small">{money(r.spend[c.currency] ?? 0, c.currency)}</div>{others.length > 0 && <div className="muted" style={{ fontSize: 12 }}>Also {others.map(x => money(r.spend[x], x)).join(', ')} (not counted against the budget)</div>}</div>
            <div className="tile"><div className="k">Remaining</div><div className="v small" style={r.remainingCents < 0 ? { color: 'var(--bad)' } : undefined}>{money(r.remainingCents, c.currency)}</div></div>
            <div className="tile"><div className="k">Cost per linked contact</div><div className="v small">{r.costPerContactCents === null ? '—' : money(r.costPerContactCents, c.currency)}</div></div>
            <div className="tile"><div className="k">Win rate</div><div className="v small">{pct(r.winRate)}</div><div className="muted" style={{ fontSize: 12 }}>{r.opportunities.won} won · {r.opportunities.lost} lost · {r.opportunities.open} open</div></div>
          </div>
          {c.trackedUrl && <p><span className="muted">Tracked link:</span> <code style={{ wordBreak: 'break-all' }}>{c.trackedUrl}</code> <button className="btn sm" onClick={() => copyText(c.trackedUrl, toast)}>Copy</button></p>}
          <div className="cols2">
            <section className="card"><h3>Linked contacts ({linked.contacts.length})</h3>
              {linked.contacts.length ? <ul className="tl">{linked.contacts.map(x => <li key={x.id}><a href={href(`mk-contact/${x.id}`)}>{x.name}</a><div className="m">{x.email}</div></li>)}</ul> : <Empty>Choose this campaign as a contact’s primary campaign to link it.</Empty>}
            </section>
            <section className="card"><h3>Linked opportunities</h3>
              <DataTable rows={linked.opportunities} rowKey={o => o.id} no={o => o.number} empty="No opportunities linked."
                columns={[{ label: 'Opportunity', render: o => <><strong>{o.title}</strong><div className="muted">{o.pipeline}</div></> }, { label: 'Stage', render: o => <Status s={o.stage} /> }, { label: 'Value', num: true, render: o => money(o.valueCents, o.currency) }]} />
            </section>
          </div>
          <div className="cols2">
            <section className="card"><h3>Marketing expenses</h3>
              <DataTable rows={linked.expenses} rowKey={e => e.id} no={e => e.number} rowClass={e => (e.state === 'Voided' ? 'voided' : '')} empty="No expenses linked."
                columns={[{ label: 'Date', render: e => fmtDate(e.date) }, { label: 'Provider', render: e => <>{e.provider}{e.state === 'Voided' && <> <Status s="Voided" /></>}</> }, { label: 'Total incl. HST', num: true, render: e => money(e.amountCents + e.hstCents, e.currency) }]} />
            </section>
            <section className="card"><h3>Team workspace items</h3>
              <DataTable rows={linked.tasks} rowKey={t => t.id} no={t => t.number} empty="No team workspace items linked."
                columns={[{ label: 'Work', render: t => <a href={href('team')}>{t.title}</a> }, { label: 'Due', render: t => fmtDate(t.dueDate) }, { label: 'Status', render: t => <Status s={t.status} /> }]} />
            </section>
          </div>
        </>
      );
    }}</Loaded>
  );
}
