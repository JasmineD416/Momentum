import { env } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { outbox } from '../src/worker/email/mail';
import { resetLimits } from '../src/worker/email/ratelimit';
import { runScheduler } from '../src/worker/email/scheduler';
import { parseAddress, replyKind } from '../src/worker/routes/emailreplies';

// Email campaigns, Phase 3: automations, replies, website enquiries into the list, consent reminders.
// Synthetic addresses only (example.test never receives mail).
const OWNER = 'owner@example.test';
type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, { method, headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: (type.includes('json') ? await res.json() : await res.text()) as Json };
}
const get = (u: string, p: string) => call(u, 'GET', p);
const post = (u: string, p: string, b: unknown = {}) => call(u, 'POST', p, b);
const put = (u: string, p: string, b: unknown) => call(u, 'PUT', p, b);
const hook = (path: string, b: unknown) => Promise.resolve(app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }, env)).then(async r => ({ status: r.status, data: await r.json() as Json }));
const nyToday = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
const days = (n: number) => new Date(Date.now() + n * 86400_000);
const raw = (sql: string, ...a: unknown[]) => (env.DB as any).raw.prepare(sql).all(...a) as Json[];
let seq = 0;
async function addMember(prefix: string, role: 'Member' | 'Administrator', divisions: string[]) {
  const email = `ea-${prefix}-${++seq}@example.test`;
  expect((await post(OWNER, '/api/members', { name: `${prefix} ${seq}`, email, role, divisions })).status).toBe(201);
  return email;
}
async function setSender(brand: string) {
  const cur = (await get(OWNER, '/api/email/overview')).data.brands.find((b: Json) => b.id === brand).sender;
  const r = await put(OWNER, `/api/email/senders/${brand}`, { fromName: 'Sample Brand', fromEmail: `news-${brand}@sample-brand.example`, replyTo: `reply-${brand}@sample-brand.example`, postalAddress: '100 Sample Street, Toronto ON M5V 0A1', contactLine: 'hello@sample-brand.example', dailyLimit: 1000, rev: cur?.rev });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  expect((await post(OWNER, `/api/email/senders/${brand}/check`)).status).toBe(200);
}
const addPerson = (brand: string, p: Json) => post(OWNER, `/api/email/lists/${brand}/subscribers`, { basis: 'express_written', consentDate: nyToday(), consentSource: 'Synthetic sign-up form', ...p });
async function template(brand: string, md: string) {
  const id = (await post(OWNER, '/api/email/templates', { brand, name: `Synthetic template ${++seq}`, blocks: [{ type: 'text', md }] })).data.id;
  const t = (await get(OWNER, `/api/email/templates/${id}`)).data.template;
  const division = ((await get(OWNER, '/api/email/brands')).data.brands as Json[]).find(b => b.id === brand)!.division;
  const rv = await addMember(`tp-${brand}`, 'Administrator', ['marketing', division]);
  const a = await post(rv, `/api/email/templates/${id}/approve`, { rev: t.rev });
  expect(a.status, JSON.stringify(a.data)).toBe(200);
  return id as string;
}
const auto = async (id: string) => (await get(OWNER, `/api/email/automations/${id}`)).data;
/** Creates, approves (author + another reviewer) and switches on an automation. */
async function live(brand: string, def: Json) {
  const r = await post(OWNER, '/api/email/automations', { brand, name: `Synthetic automation ${++seq}`, ...def });
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  const id = r.data.id as string;
  expect((await post(OWNER, `/api/email/automations/${id}/submit`, { rev: (await auto(id)).automation.rev })).status).toBe(200);
  const division = ((await get(OWNER, '/api/email/brands')).data.brands as Json[]).find(b => b.id === brand)!.division;
  const rv = await addMember(`rv-${brand}`, 'Administrator', ['marketing', division]);
  const a = await post(rv, `/api/email/automations/${id}/approve`, { rev: (await auto(id)).automation.rev });
  expect(a.status, JSON.stringify(a.data)).toBe(200);
  if (!a.data.approved) expect((await post(OWNER, `/api/email/automations/${id}/approve`, { rev: (await auto(id)).automation.rev })).status).toBe(200);
  const on = await post(OWNER, `/api/email/automations/${id}/activate`, { rev: (await auto(id)).automation.rev });
  expect(on.status, JSON.stringify(on.data)).toBe(200);
  return id;
}
const sentTo = (email: string) => outbox.filter(m => m.to === email);
const runOf = (automationId: string, email: string) => raw('SELECT r.* FROM email_automation_runs r JOIN subscribers s ON s.id = r.subscriber_id WHERE r.automation_id = ? AND s.email = ?', automationId, email);

beforeEach(async () => { resetLimits(); await get(OWNER, '/api/me'); });

describe('automations', () => {
  it('is approved by someone else, can’t change while on, and sends a welcome series through the gate', async () => {
    await setSender('lawgirl');
    const t1 = await template('lawgirl', 'Welcome to the list, {{first_name|friend}}. Here are three practical things to know before you get started with us this season.');
    const t2 = await template('lawgirl', 'Thanks for reading. Since you clicked last time, here is the longer guide with the steps in more detail for your planning.');
    const def = { trigger: { type: 'subscribed' }, steps: [
      { type: 'send', templateId: t1, subject: 'Welcome, {{first_name}}' }, { type: 'wait', days: 4 },
      { type: 'branch', if: 'clicked', else: 'end' }, { type: 'send', templateId: t2, subject: 'The longer guide' },
    ] };
    // The author can't approve their own automation, and it can't be switched on until approved.
    const draft = (await post(OWNER, '/api/email/automations', { brand: 'lawgirl', name: 'Synthetic draft', ...def })).data.id;
    expect((await post(OWNER, `/api/email/automations/${draft}/activate`, { rev: (await auto(draft)).automation.rev })).status).toBe(409);
    await post(OWNER, `/api/email/automations/${draft}/submit`, { rev: (await auto(draft)).automation.rev });
    expect((await post(OWNER, `/api/email/automations/${draft}/approve`, { rev: (await auto(draft)).automation.rev })).status).toBe(403);
    expect((await post(OWNER, '/api/email/automations', { brand: 'lawgirl', name: 'No email', trigger: { type: 'subscribed' }, steps: [{ type: 'wait', days: 1 }] })).status).toBe(400);

    const id = await live('lawgirl', def);
    expect((await put(OWNER, `/api/email/automations/${id}`, { name: 'Changed', ...def, rev: (await auto(id)).automation.rev })).status).toBe(409);

    // Only people who subscribe after it's switched on are started.
    await addPerson('lawgirl', { email: 'ea-clicker@example.test', firstName: 'Casey' });
    await addPerson('lawgirl', { email: 'ea-quiet@example.test', firstName: 'Quinn' });
    await runScheduler(env);
    expect(sentTo('ea-clicker@example.test').map(m => m.subject)).toEqual(['Welcome, Casey']);
    expect(sentTo('ea-quiet@example.test')).toHaveLength(1);
    // The emails don't show in Mailings, but have their own report, and can only be changed on the automation.
    const d = await auto(id);
    expect(d.emails).toHaveLength(1);
    expect(d.emails[0].sentCount).toBe(2);
    expect((await get(OWNER, '/api/email/mailings')).data.mailings.some((m: Json) => m.id === d.emails[0].id)).toBe(false);
    expect((await post(OWNER, `/api/email/mailings/${d.emails[0].id}/submit`, { rev: 1 })).status).toBe(409);

    // One clicks; five days later the clicker gets the second email and the other person ends at the branch.
    raw("UPDATE mailing_recipients SET first_click_at = sent_at WHERE email = 'ea-clicker@example.test' AND mailing_id = ?", d.emails[0].id);
    await runScheduler(env, new Date(Date.now() + 3 * 60_000));
    expect(runOf(id, 'ea-quiet@example.test')[0]).toMatchObject({ status: 'Active', step: 2 });
    await runScheduler(env, days(5));
    await runScheduler(env, new Date(days(5).getTime() + 5 * 60_000));
    expect(sentTo('ea-clicker@example.test').map(m => m.subject)).toEqual(['Welcome, Casey', 'The longer guide']);
    expect(sentTo('ea-quiet@example.test')).toHaveLength(1);
    expect(runOf(id, 'ea-quiet@example.test')[0]).toMatchObject({ status: 'Completed' });
    expect(runOf(id, 'ea-quiet@example.test')[0].outcome).toContain('didn’t click');
    await runScheduler(env, new Date(days(5).getTime() + 20 * 60_000));
    expect(runOf(id, 'ea-clicker@example.test')[0]).toMatchObject({ status: 'Completed', outcome: 'Finished every step' });

    // Pausing allows a change, which needs approving again.
    expect((await post(OWNER, `/api/email/automations/${id}/pause`, { rev: (await auto(id)).automation.rev })).status).toBe(200);
    expect((await put(OWNER, `/api/email/automations/${id}`, { name: 'Changed', ...def, rev: (await auto(id)).automation.rev })).status).toBe(200);
    expect((await auto(id)).automation).toMatchObject({ approvalStatus: 'Not submitted', status: 'Paused' });
    expect((await post(OWNER, `/api/email/automations/${id}/activate`, { rev: (await auto(id)).automation.rev })).status).toBe(409);
  });

  it('lets people leave when they unsubscribe, and waits for the frequency cap', async () => {
    await setSender('lawgirl');
    const t1 = await template('lawgirl', 'A first note with enough real words in it to be a proper message for the reader this week.');
    const id = await live('lawgirl', { trigger: { type: 'tag_added', tag: 'Synthetic VIP' }, steps: [
      { type: 'tag', action: 'add', tag: 'Synthetic welcomed' }, { type: 'task', title: 'Call to say hello', dueDays: 1 },
      { type: 'wait', days: 1 }, { type: 'send', templateId: t1, subject: 'A note for you' },
    ] });
    const a = (await addPerson('lawgirl', { email: 'ea-tag@example.test', tags: ['Old tag'] })).data.id;
    const b = (await addPerson('lawgirl', { email: 'ea-leaver@example.test' })).data.id;
    await runScheduler(env);
    expect(runOf(id, 'ea-tag@example.test')).toHaveLength(0);
    for (const s of [a, b]) expect((await put(OWNER, `/api/email/subscribers/${s}/tags`, { brand: 'lawgirl', tags: ['Old tag', 'Synthetic VIP'] })).status).toBe(200);
    await runScheduler(env);
    expect(raw("SELECT g.name FROM email_subscriber_tags st JOIN email_tags g ON g.id = st.tag_id WHERE st.subscriber_id = ? ORDER BY g.name", a).map(r => r.name)).toContain('Synthetic welcomed');
    expect(raw("SELECT title FROM mc_tasks WHERE title LIKE 'Call to say hello: %'").length).toBeGreaterThanOrEqual(2);
    // One unsubscribes before the email: they leave and get nothing.
    raw("UPDATE subscriptions SET status = 'Unsubscribed' WHERE subscriber_id = ? AND brand = 'lawgirl'", b);
    // The other was emailed by the brand yesterday, so the automation waits for the frequency cap.
    raw(`INSERT INTO mailings (id, brand, name, status, purpose, created_at, updated_at) VALUES ('ea-recent', 'lawgirl', 'Synthetic recent', 'Sent', 'marketing', ?, ?)`, new Date().toISOString(), new Date().toISOString());
    raw(`INSERT INTO mailing_recipients (id, mailing_id, subscriber_id, email, status, sent_at) VALUES ('ea-recent-r', 'ea-recent', ?, 'ea-tag@example.test', 'Sent', ?)`, a, days(0.5).toISOString());
    await runScheduler(env, days(1.1));
    await runScheduler(env, new Date(days(1.1).getTime() + 15 * 60_000));
    expect(runOf(id, 'ea-leaver@example.test')[0]).toMatchObject({ status: 'Left', outcome: 'Left: unsubscribed' });
    expect(runOf(id, 'ea-tag@example.test')[0]).toMatchObject({ status: 'Active', tries: 1 });
    expect(sentTo('ea-tag@example.test').map(m => m.subject), JSON.stringify(raw("SELECT r.status, r.skip_reason, r.sent_at, m.name FROM mailing_recipients r JOIN mailings m ON m.id = r.mailing_id WHERE r.email = 'ea-tag@example.test'"))).toHaveLength(0);
    await runScheduler(env, days(4));
    await runScheduler(env, new Date(days(4).getTime() + 15 * 60_000));
    expect(sentTo('ea-tag@example.test').map(m => m.subject)).toEqual(['A note for you']);
    expect(runOf(id, 'ea-tag@example.test')[0].status).toBe('Completed');
  });

  it('starts date automations on the day, and can run again for a new date', async () => {
    await setSender('cbpla');
    expect((await put(OWNER, '/api/email/fields/cbpla', { fields: [{ key: 'renewal_date', label: 'Renewal date', type: 'date' }] })).status).toBe(200);
    const t1 = await template('cbpla', 'Your membership renews soon. Here is what is included this year and how to renew in a few minutes online.');
    const id = await live('cbpla', { trigger: { type: 'date_field', field: 'renewal_date', offsetDays: -30 }, steps: [{ type: 'send', templateId: t1, subject: 'Renewal on {{custom.renewal_date}}' }] });
    const due = nyToday(days(30)), later = nyToday(days(31));
    const s1 = (await addPerson('cbpla', { email: 'ea-renew@example.test' })).data.id;
    const s2 = (await addPerson('cbpla', { email: 'ea-notyet@example.test' })).data.id;
    await put(OWNER, `/api/email/subscribers/${s1}/custom`, { brand: 'cbpla', values: { renewal_date: due } });
    await put(OWNER, `/api/email/subscribers/${s2}/custom`, { brand: 'cbpla', values: { renewal_date: later } });
    await runScheduler(env);
    expect(sentTo('ea-renew@example.test').map(m => m.subject)).toEqual([`Renewal on ${due}`]);
    expect(sentTo('ea-notyet@example.test')).toHaveLength(0);
    expect(runOf(id, 'ea-renew@example.test')[0].cycle).toBe(due);
  });
});

describe('replies', () => {
  it('reads addresses and kinds', () => {
    expect(parseAddress('Sam Sample <Sam@Example.TEST>')).toEqual({ email: 'sam@example.test', name: 'Sam Sample' });
    expect(replyKind('Re: Hello', 'Please remove me from this list')).toBe('Unsubscribe request');
    expect(replyKind('Automatic reply: Hello', 'I am away')).toBe('Out of office');
    expect(replyKind('Re: Hello', 'Thanks, can we talk next week?')).toBe('Reply');
  });

  it('files forwarded replies against the brand and contact, and lets staff act on them', async () => {
    await setSender('lawgirl');
    const sid = (await addPerson('lawgirl', { email: 'ea-replier@example.test', firstName: 'Riley' })).data.id;
    const staff = await addMember('mk', 'Member', ['marketing']);
    expect((await post(staff, '/api/email/reply-links', { name: 'Forwarder' })).status).toBe(403);
    const link = await post(OWNER, '/api/email/reply-links', { name: 'Forwarder' });
    expect(link.status).toBe(201);
    const path = new URL(link.data.url).pathname;
    expect((await hook('/hooks/email-reply/not-a-real-token-but-long-enough-xx', {})).status).toBe(404);
    const msg = { from: 'Riley Sample <ea-replier@example.test>', recipient: 'reply-lawgirl@sample-brand.example', subject: 'Re: Welcome', 'body-plain': 'Please remove me from your list.', 'Message-Id': '<m1@example.test>' };
    expect((await hook(path, msg)).data.filed).toBe(true);
    expect((await hook(path, msg)).data.filed).toBe(false); // the same message again
    expect((await hook(path, { ...msg, recipient: 'someone-else@example.test', 'Message-Id': '<m2@example.test>' })).data.filed).toBe(false);
    const list = (await get(OWNER, '/api/email/replies?brand=lawgirl')).data;
    const r = list.replies.find((x: Json) => x.fromEmail === 'ea-replier@example.test');
    expect(r).toMatchObject({ kind: 'Unsubscribe request', subscriberId: sid, fromName: 'Riley Sample', status: 'New', listStatus: 'Subscribed' });
    expect((await get(OWNER, '/api/attention')).data.alerts.some((a: Json) => a.kind === 'Email replies')).toBe(true);

    // PNCs are only for the law firm; a marketing contact can be made for any brand.
    expect((await post(OWNER, `/api/email/replies/${r.id}/pnc`)).status).toBe(409);
    expect((await post(OWNER, `/api/email/replies/${r.id}/unsubscribe`)).status).toBe(200);
    expect(raw("SELECT status FROM subscriptions WHERE subscriber_id = ? AND brand = 'lawgirl'", sid)[0].status).toBe('Unsubscribed');
    const ct = await post(OWNER, `/api/email/replies/${r.id}/contact`);
    expect(ct.status).toBe(201);
    expect(raw('SELECT source, email FROM mk_contacts WHERE id = ?', ct.data.id)[0]).toMatchObject({ source: 'Email reply', email: 'ea-replier@example.test' });
  });

  it('makes a PNC from a law-firm reply only for people with JD Law access', async () => {
    const logged = await post(OWNER, '/api/email/replies', { brand: 'jdco', from: 'ea-lead@example.test', fromName: 'Lee Sample', subject: 'Re: Before disaster strikes', body: 'Our warehouse flooded last week. Can someone call me?' });
    expect(logged.status).toBe(201);
    const mk = await addMember('mkonly', 'Member', ['marketing', 'jdco']);
    raw("UPDATE members SET divisions = '[\"marketing\"]' WHERE email = ?", mk);
    expect((await post(mk, `/api/email/replies/${logged.data.id}/pnc`)).status).toBe(404); // can't see JD Law's replies at all
    const p = await post(OWNER, `/api/email/replies/${logged.data.id}/pnc`);
    expect(p.status).toBe(201);
    const pnc = raw('SELECT name, email, status, data FROM pncs WHERE id = ?', p.data.id)[0];
    expect(pnc).toMatchObject({ name: 'Lee Sample', email: 'ea-lead@example.test', status: 'New' });
    expect(JSON.parse(pnc.data).summary).toContain('warehouse flooded');
    expect((await post(OWNER, `/api/email/replies/${logged.data.id}/pnc`)).status).toBe(409);
  });
});

describe('website enquiries into the email list', () => {
  it('adds people who tick the box (express) or everyone (implied, 6 months), as the link says', async () => {
    const link = (await post(OWNER, '/api/web-intake/links', { name: 'Synthetic site form' })).data;
    const path = new URL(link.url).pathname;
    expect((await put(OWNER, `/api/web-intake/links/${link.id}/email`, { emailBrand: 'jdco', emailMode: 'checkbox', emailWording: 'short' })).status).toBe(400);
    expect((await put(OWNER, `/api/web-intake/links/${link.id}/email`, { emailBrand: 'jdco', emailMode: 'checkbox', emailWording: 'Yes, send me email updates from JD Law. I can unsubscribe at any time.' })).status).toBe(200);
    const sub = (email: string) => raw("SELECT sub.consent_basis, sub.implied_until, sub.status FROM subscriptions sub JOIN subscribers s ON s.id = sub.subscriber_id WHERE s.email = ? AND sub.brand = 'jdco'", email)[0];
    await hook(path, { name: 'Tia Ticked', email: 'ea-ticked@example.test', message: 'Question about a claim', 'Subscribe to newsletter': 'yes' });
    await hook(path, { name: 'Una Unticked', email: 'ea-unticked@example.test', message: 'Another question' });
    expect(sub('ea-ticked@example.test')).toMatchObject({ consent_basis: 'express_written', status: 'Subscribed' });
    expect(sub('ea-unticked@example.test')).toBeUndefined();
    expect(raw("SELECT request_wording FROM consent_evidence e JOIN subscribers s ON s.id = e.subscriber_id WHERE s.email = 'ea-ticked@example.test'")[0].request_wording).toContain('JD Law');

    await put(OWNER, `/api/web-intake/links/${link.id}/email`, { emailBrand: 'jdco', emailMode: 'inquiry' });
    await hook(path, { name: 'Ivy Inquiry', email: 'ea-inquiry@example.test', message: 'A third question' });
    expect(sub('ea-inquiry@example.test')).toMatchObject({ consent_basis: 'implied_ebr_inquiry', status: 'Subscribed' });
    expect(sub('ea-inquiry@example.test').implied_until > nyToday(days(150))).toBe(true);
    // Someone who unsubscribed isn't put back by an enquiry.
    raw("UPDATE subscriptions SET status = 'Unsubscribed' WHERE brand = 'jdco' AND subscriber_id = (SELECT id FROM subscribers WHERE email = 'ea-inquiry@example.test')");
    await hook(path, { name: 'Ivy Inquiry', email: 'ea-inquiry@example.test', message: 'A fourth question' });
    expect(sub('ea-inquiry@example.test').status).toBe('Unsubscribed');
  });

  it('reminds staff when implied consent is about to end', async () => {
    await addPerson('lawgirl', { email: 'ea-ending@example.test', basis: 'implied_ebr_inquiry', consentDate: nyToday(days(-170)), consentSource: 'Synthetic enquiry' });
    const alerts = (await get(OWNER, '/api/attention')).data.alerts as Json[];
    expect(alerts.some(a => a.kind === 'Email consent ending' && a.link === 'email-list/lawgirl')).toBe(true);
  });
});
