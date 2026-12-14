import { env } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';

// Calendar entries people add, with colour categories. Made-up data only.
const OWNER = 'owner@example.test';
type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method, headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: (type.includes('json') ? await res.json() : await res.text()) as Json };
}
const get = (u: string, p: string) => call(u, 'GET', p);
const post = (u: string, p: string, b: unknown = {}) => call(u, 'POST', p, b);
const put = (u: string, p: string, b: unknown) => call(u, 'PUT', p, b);
const del = (u: string, p: string) => call(u, 'DELETE', p, {});
let seq = 0;
async function addMember(prefix: string, role: 'Member' | 'Administrator', divisions: string[]) {
  const email = `cal-${prefix}-${++seq}@example.test`;
  const r = await post(OWNER, '/api/members', { name: `${prefix} ${seq}`, email, role, divisions });
  expect(r.status).toBe(201);
  return { id: r.data.id as string, email };
}
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const items = async (u: string, month = '2031-03') => (await get(u, `/api/calendar?month=${month}`)).data.items as Json[];
const entry = (extra: Json = {}) => ({ category: 'General', title: 'Sample entry', startDate: '2031-03-10', ...extra });

beforeEach(async () => { await get(OWNER, '/api/me'); });

describe('calendar entries', () => {
  it('lets people add entries in the categories they may use', async () => {
    const staff = await addMember('staff', 'Member', ['marketing']);
    const plain = await addMember('plain', 'Member', ['accounting']);
    const lawyer = await addMember('law', 'Member', ['jdco']);
    const admin = await addMember('adm', 'Administrator', ['accounting']);

    expect((await get(plain.email, '/api/calendar?month=2031-03')).data.canAdd).toEqual(['Staff off work', 'General']);
    expect((await get(staff.email, '/api/calendar?month=2031-03')).data.canAdd).toEqual(['Marketing', 'Staff off work', 'General']);
    expect((await get(OWNER, '/api/calendar?month=2031-03')).data.canAdd).toHaveLength(6);
    expect((await get(lawyer.email, '/api/calendar?month=2031-03')).data.canAdd).toEqual(['Staff off work', 'Urgent legal reminder', 'PNC meeting', 'General']);
    expect((await post(plain.email, '/api/calendar/entries', entry({ category: 'PNC meeting' }))).status).toBe(403);

    expect((await post(plain.email, '/api/calendar/entries', entry({ category: 'Marketing' }))).status).toBe(403);
    expect((await post(plain.email, '/api/calendar/entries', entry({ category: 'Firm announcement' }))).status).toBe(403);
    expect((await post(plain.email, '/api/calendar/entries', entry({ category: 'Urgent legal reminder' }))).status).toBe(403);
    expect((await post(plain.email, '/api/calendar/entries', entry({ category: 'Staff off work', memberId: staff.id }))).status).toBe(403);
    expect((await post(plain.email, '/api/calendar/entries', entry({ title: '' }))).status).toBe(400);
    expect((await post(plain.email, '/api/calendar/entries', entry({ startTime: '25:00' }))).status).toBe(400);
    expect((await post(plain.email, '/api/calendar/entries', entry({ endDate: '2031-03-01' }))).status).toBe(400);

    expect((await post(staff.email, '/api/calendar/entries', entry({ category: 'Marketing', title: 'Sample launch' }))).status).toBe(201);
    expect((await post(admin.email, '/api/calendar/entries', entry({ category: 'Firm announcement', title: 'Sample closure', startTime: '09:30' }))).status).toBe(201);
    expect((await post(plain.email, '/api/calendar/entries', entry({ category: 'Staff off work', title: 'Vacation', startDate: '2031-03-30', endDate: '2031-04-02' }))).status).toBe(201);
    expect((await post(admin.email, '/api/calendar/entries', entry({ category: 'Staff off work', title: 'Away', memberId: staff.id }))).status).toBe(201);
    expect((await post(lawyer.email, '/api/calendar/entries', entry({ category: 'Urgent legal reminder', title: 'Sample filing deadline' }))).status).toBe(201);

    const all = await items(OWNER);
    const by = (t: string) => all.filter(i => String(i.title).includes(t));
    expect(by('Sample launch')[0]).toMatchObject({ category: 'Marketing', date: '2031-03-10' });
    expect(by('Sample closure')[0].title).toBe('09:30 Sample closure');
    expect(by('Away')[0].title).toMatch(/^staff \d+: Away$/);
    // Multi-day time off shows on each day in the month.
    expect(by('Vacation').map(i => i.date)).toEqual(['2031-03-30', '2031-03-31']);
    expect((await items(OWNER, '2031-04')).filter(i => String(i.title).includes('Vacation')).map(i => i.date)).toEqual(['2031-04-01', '2031-04-02']);

    // Urgent legal reminders are for JD Law staff only.
    expect(by('Sample filing deadline')[0].category).toBe('Urgent legal reminder');
    expect((await items(plain.email)).some(i => String(i.title).includes('Sample filing deadline'))).toBe(false);
    expect((await items(lawyer.email)).some(i => String(i.title).includes('Sample filing deadline'))).toBe(true);
    const legalId = by('Sample filing deadline')[0].entryId;
    expect((await get(plain.email, `/api/calendar/entries/${legalId}`)).status).toBe(404);
  });

  it('lets the creator or an administrator change or remove an entry', async () => {
    const a = await addMember('a', 'Member', ['accounting']);
    const b = await addMember('b', 'Member', ['accounting']);
    const id = (await post(a.email, '/api/calendar/entries', entry({ title: 'Sample meeting', startDate: '2031-05-05' }))).data.id as string;
    let e = (await get(b.email, `/api/calendar/entries/${id}`)).data.entry;
    expect(e.canEdit).toBe(false);
    expect((await put(b.email, `/api/calendar/entries/${id}`, entry({ title: 'x', rev: e.rev }))).status).toBe(403);
    expect((await del(b.email, `/api/calendar/entries/${id}`)).status).toBe(403);

    e = (await get(a.email, `/api/calendar/entries/${id}`)).data.entry;
    expect(e).toMatchObject({ canEdit: true, title: 'Sample meeting', endDate: '2031-05-05' });
    expect((await put(a.email, `/api/calendar/entries/${id}`, entry({ title: 'Sample meeting moved', startDate: '2031-05-06', rev: e.rev }))).status).toBe(200);
    expect((await put(a.email, `/api/calendar/entries/${id}`, entry({ title: 'Stale', rev: e.rev }))).status).toBe(409);

    expect((await get(OWNER, `/api/calendar/entries/${id}`)).data.entry.canEdit).toBe(true);
    expect((await del(OWNER, `/api/calendar/entries/${id}`)).status).toBe(200);
    expect((await get(a.email, `/api/calendar/entries/${id}`)).status).toBe(404);
  });

  it('shows PNC meetings to JD Law staff, from the PNC and entered by hand', async () => {
    const lawyer = await addMember('law3', 'Member', ['jdco']);
    const plain = await addMember('plain3', 'Member', ['accounting']);
    const me = (await get(OWNER, '/api/me')).data.member.id;
    expect((await post(OWNER, '/api/pncs', { name: 'Sample Prospect', status: 'Consult booked', data: { intakeStaffId: me, meetingDate: '2031-06-12', meetingTime: '25:00' } })).status).toBe(400);
    const pnc = (await post(OWNER, '/api/pncs', { name: 'Sample Prospect', status: 'Consult booked', data: { intakeStaffId: me, meetingDate: '2031-06-12', meetingTime: '14:00' } })).data.id;
    expect((await post(lawyer.email, '/api/calendar/entries', entry({ category: 'PNC meeting', title: 'Sample walk-in consult', startDate: '2031-06-13' }))).status).toBe(201);

    const seen = await items(lawyer.email, '2031-06');
    expect(seen.find(i => i.kind === 'PNC meeting' && !i.entryId)).toMatchObject({ date: '2031-06-12', category: 'PNC meeting', title: '14:00 Sample Prospect', link: `pnc/${pnc}` });
    expect(seen.find(i => i.entryId)).toMatchObject({ date: '2031-06-13', category: 'PNC meeting' });
    expect((await items(plain.email, '2031-06')).filter(i => i.category === 'PNC meeting')).toHaveLength(0);
  });

  it('puts urgent legal reminders due soon in the JD Law Attention Centre', async () => {
    const lawyer = await addMember('law2', 'Member', ['jdco']);
    const plain = await addMember('plain2', 'Member', ['accounting']);
    await post(lawyer.email, '/api/calendar/entries', entry({ category: 'Urgent legal reminder', title: 'Sample notice due', startDate: today() }));
    const alerts = async (u: string) => { const d = (await get(u, '/api/attention')).data; return ((d.alerts ?? d) as Json[]).filter(x => String(x.key).startsWith('cal-legal:')); };
    expect((await alerts(lawyer.email)).map(x => x.title)).toContain('Sample notice due');
    expect(await alerts(plain.email)).toHaveLength(0);
  });
});
