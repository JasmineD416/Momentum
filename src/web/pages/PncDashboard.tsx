import { api } from '../api';
import { fmtDate } from '../format';
import { href } from '../router';
import { DataTable, Loaded, PageHead, useLoad } from '../ui';

type Row = { key: string; label: string; group: string; today: number; week: number; month: number; ytd: number; years: Record<string, number> };
type Dash = { today: string; weekStart: string; year: string; pastYears: string[]; rows: Row[]; undatedFiles: number };

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const n = (x: number) => (x ? <strong>{x}</strong> : <span className="muted">0</span>);

/** JD Law › PNC dashboard: PNCs in and how PNCs and files ended, by day, week, month, year to date and full past years. */
export function PncDashboard() {
  const d = useLoad(() => api.get<Dash>('/api/pnc-dashboard'), []);
  return (
    <>
      <PageHead title="PNC dashboard" sub="New PNCs and how PNCs and files end, for today, this week, this month and the year to date. On January 1 the year to date starts again and the year just ended moves to its own full-year column." />
      <Loaded state={d}>{x => {
        const month = MONTHS[Number(x.today.slice(5, 7)) - 1];
        return (
          <>
            <div className="tiles">
              {x.rows.slice(0, 4).map(r => <div className="tile" key={r.key}><div className="k">{r.label}, {x.year} to date</div><div className="v">{r.ytd}</div><div className="muted" style={{ fontSize: 12 }}>{r.today} today · {r.week} this week · {r.month} in {month}</div></div>)}
            </div>
            {(['PNCs', 'Files'] as const).map(g => (
              <section className="card" key={g}>
                <h3>{g === 'PNCs' ? 'PNCs' : 'Files (after we opened a file)'}</h3>
                <DataTable rows={x.rows.filter(r => r.group === g)} rowKey={r => r.key} empty="Nothing to show."
                  columns={[
                    { label: 'Measure', render: r => r.label },
                    { label: 'Today', num: true, render: r => n(r.today) },
                    { label: `This week (from ${fmtDate(x.weekStart)})`, num: true, render: r => n(r.week) },
                    { label: `This month (${month})`, num: true, render: r => n(r.month) },
                    { label: `Year to date (${x.year})`, num: true, render: r => n(r.ytd) },
                    ...x.pastYears.map(y => ({ label: `${y} full year`, num: true, render: (r: Row) => n(r.years[y] ?? 0) })),
                  ]} />
              </section>
            ))}
            {x.undatedFiles > 0 && <p className="note">{x.undatedFiles} closed or transferred {x.undatedFiles === 1 ? 'file has' : 'files have'} no closing date yet, so {x.undatedFiles === 1 ? 'it isn’t' : 'they aren’t'} counted. Open {x.undatedFiles === 1 ? 'it' : 'them'} in the <a href={href('file-chart')}>File chart</a> and fill in how the file closed and the date.</p>}
            <section className="card">
              <h3>How these are counted</h3>
              <ul className="muted" style={{ margin: 0, paddingLeft: 18 }}>
                <li><b>New PNCs</b>: by the date the person first contacted us (or the day the PNC was added, if that isn’t recorded).</li>
                <li><b>Retained us</b>: PNCs now marked Retained, by the retainer date (or the day it was marked Retained).</li>
                <li><b>Advised we cannot assist</b>: PNCs now marked Not retained, by the day they were marked.</li>
                <li><b>Referred to another lawyer</b>: PNCs now marked Referred through the referral steps, by the day they were referred.</li>
                <li><b>Files</b>: from the File chart. When a file moves to Settled – Closed, choose Settled or Closed without a monetary settlement (for example, a dismissal without costs) and the date. Moving a file to Transferred counts it as transferred out that day.</li>
                <li>Today, weeks (Monday to Sunday) and months follow Toronto time.</li>
              </ul>
            </section>
          </>
        );
      }}</Loaded>
    </>
  );
}
