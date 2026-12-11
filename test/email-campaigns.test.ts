import { env } from './env';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { addressDeps } from '../src/worker/email/addresses';
import { outbox, readUnsubscribeToken, unsubscribeToken } from '../src/worker/email/mail';
import { runScheduler } from '../src/worker/email/scheduler';
import { clearSnsCache, snsDeps, stringToSign } from '../src/worker/email/sns';
import { blocksToHtml, checkMailing, renderEmail } from '../src/shared/email';

// Email campaigns, Phase 1: consent gate, approvals, segments, SNS signatures, preference centre.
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
const patch = (u: string, p: string, b: unknown) => call(u, 'PATCH', p, b);

let seq = 0;
async function addMember(prefix: string, role: 'Member' | 'Administrator', divisions: string[]) {
  const email = `ec-${prefix}-${++seq}@example.test`;
  const r = await post(OWNER, '/api/members', { name: `${prefix} ${seq}`, email, role, divisions });
  expect(r.status).toBe(201);
  return { id: r.data.id as string, email };
}
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
async function setSender(brand: string, extra: Json = {}) {
  const cur = (await get(OWNER, '/api/email/overview')).data.brands.find((b: Json) => b.id === brand).sender;
  const r = await put(OWNER, `/api/email/senders/${brand}`, { fromName: 'Sample Brand', fromEmail: 'news@sample-brand.example', postalAddress: '100 Sample Street, Toronto ON M5V 0A1', contactLine: 'hello@sample-brand.example', dailyLimit: 1000, ...extra, rev: cur?.rev });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  expect((await post(OWNER, `/api/email/senders/${brand}/check`)).status).toBe(200);
}
const addPerson = (user: string, brand: string, p: Json) => post(user, `/api/email/lists/${brand}/subscribers`, { basis: 'express_written', consentDate: today(), consentSource: 'Synthetic sign-up form', ...p });
const mailing = (brand: string, extra: Json = {}) => ({
  brand, name: 'Synthetic mailing', subject: 'Before the storm: three checks', preheader: 'A short note on preparing your property',
  format: 'markdown', body: '# Hello {{first_name|there}}\n\nHere is a short note with a few practical steps to prepare before winter weather arrives, and how to reach us with any questions about coverage.\n\n[[Read the checklist|https://sample-brand.example/checklist]]', ...extra,
});
const detail = async (id: string) => (await get(OWNER, `/api/email/mailings/${id}`)).data;
const reviewers: Record<string, string> = {};
async function reviewer(brand: string) {
  const division = ((await get(OWNER, '/api/email/brands')).data.brands as Json[]).find(b => b.id === brand)!.division;
  if (!reviewers[brand]) reviewers[brand] = (await addMember(`rv-${brand}`, 'Administrator', ['marketing', division])).email;
  return reviewers[brand];
}
async function approve(id: string) {
  const brand = (await detail(id)).mailing.brand;
  expect((await post(OWNER, `/api/email/mailings/${id}/submit`, { rev: (await detail(id)).mailing.rev })).status).toBe(200);
  const a = await post(await reviewer(brand), `/api/email/mailings/${id}/approve`, { rev: (await detail(id)).mailing.rev });
  expect(a.status, JSON.stringify(a.data)).toBe(200);
  if (!a.data.approved) expect((await post(OWNER, `/api/email/mailings/${id}/approve`, { rev: (await detail(id)).mailing.rev })).data.approved).toBe(true);
  return (await detail(id)).mailing.rev as number;
}

const snsKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
snsDeps.fetchCert = async () => snsKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
let snsSeq = 0;
function sns(message: Json, extra: Json = {}, key = snsKey.privateKey) {
  const m: Json = { Type: 'Notification', MessageId: `ec-sns-${++snsSeq}`, TopicArn: 'arn:aws:sns:ca-central-1:000000000000:momentum', Message: JSON.stringify(message),
    Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: 'https://sns.ca-central-1.amazonaws.com/SimpleNotificationService-x.pem', ...extra };
  m.Signature = createSign('RSA-SHA256').update(stringToSign(m)).sign(key, 'base64');
  return m;
}
const hook = (m: Json) => app.request('http://localhost/hooks/ses?token=test-hook-token', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(m) }, env);

beforeEach(async () => { await get(OWNER, '/api/me'); });

describe('brands', () => {
  it('lists the ten brands, with the new ones still being set up', async () => {
    const b = (await get(OWNER, '/api/email/brands')).data.brands as Json[];
    expect(b.map(x => x.id)).toEqual(['jdco', 'lawgirl', 'plstack', 'cbpla', 'publishing', 'kitchen', 'mitigate', 'regulate', 'solterra', 'holdings']);
    expect(b.find(x => x.id === 'solterra')).toMatchObject({ status: 'Setting up', division: 'properties' });
    const staff = await addMember('pls', 'Member', ['marketing', 'plstack']);
    expect(((await get(staff.email, '/api/email/brands')).data.brands as Json[]).map(x => x.id)).toEqual(['plstack', 'mitigate', 'regulate']);
  });
  it('needs a verified domain and a contact line before a brand can send', async () => {
    expect((await put(OWNER, '/api/email/senders/regulate', { fromName: 'Regulate', fromEmail: 'news@regulate.example', postalAddress: '100 Sample Street, Toronto ON', dailyLimit: 100 })).status).toBe(400);
    const brand = () => get(OWNER, '/api/email/brands').then(r => (r.data.brands as Json[]).find(x => x.id === 'regulate')!);
    const b = await brand();
    expect((await put(OWNER, '/api/email/brands/regulate', { status: 'Active', legalName: 'Sample Inc.', frequencyDays: 3, rev: b.rev })).status).toBe(400);
    await setSender('regulate');
    expect((await brand()).status).toBe('Active');
  });
});

describe('approvals', () => {
  it('needs a reviewer and a lawyer for JD Law, never the author, and approval again after any edit', async () => {
    await setSender('jdco');
    await addPerson(OWNER, 'jdco', { email: 'law.reader@example.test' });
    const author = await addMember('author', 'Administrator', ['marketing', 'jdco']);
    const rv = await reviewer('jdco');
    const m = await post(author.email, '/api/email/mailings', mailing('jdco'));
    const id = m.data.id;
    // Not submitted: can't be sent.
    expect((await post(OWNER, `/api/email/mailings/${id}/send`, { rev: (await detail(id)).mailing.rev })).status).toBe(400);
    expect((await post(author.email, `/api/email/mailings/${id}/submit`, { rev: (await detail(id)).mailing.rev })).status).toBe(200);
    // The author can't approve their own mailing.
    expect((await post(author.email, `/api/email/mailings/${id}/approve`, { rev: (await detail(id)).mailing.rev })).status).toBe(403);
    const first = await post(rv, `/api/email/mailings/${id}/approve`, { rev: (await detail(id)).mailing.rev });
    expect(first.data).toMatchObject({ approved: false, waitingFor: 'a lawyer' });
    expect((await post(rv, `/api/email/mailings/${id}/approve`, { rev: (await detail(id)).mailing.rev })).status).toBe(409);
    expect((await post(OWNER, `/api/email/mailings/${id}/send`, { rev: (await detail(id)).mailing.rev })).status).toBe(400);
    const lawyer = await post(OWNER, `/api/email/mailings/${id}/approve`, { rev: (await detail(id)).mailing.rev, comment: 'Meets the Law Society marketing rules.' });
    expect(lawyer.data.approved).toBe(true);
    let d = await detail(id);
    expect(d.mailing.approvalStatus).toBe('Approved');
    expect(d.approvals.map((a: Json) => a.role)).toEqual(['reviewer+licensee', 'reviewer', 'author']);
    // Editing afterwards takes the approval away.
    expect((await patch(author.email, `/api/email/mailings/${id}`, { ...mailing('jdco', { subject: 'Before the storm: four checks' }), rev: d.mailing.rev })).status).toBe(200);
    d = await detail(id);
    expect(d.mailing.approvalStatus).toBe('Not submitted');
    expect((await post(OWNER, `/api/email/mailings/${id}/send`, { rev: d.mailing.rev })).data.error).toMatch(/approved/);
    // Asking for changes needs a comment.
    await post(author.email, `/api/email/mailings/${id}/submit`, { rev: d.mailing.rev });
    expect((await post(rv, `/api/email/mailings/${id}/request-changes`, { rev: (await detail(id)).mailing.rev })).status).toBe(400);
    expect((await post(rv, `/api/email/mailings/${id}/request-changes`, { rev: (await detail(id)).mailing.rev, comment: 'Soften the second paragraph.' })).status).toBe(200);
    expect((await detail(id)).mailing.approvalStatus).toBe('Changes requested');
    // Approval records can't be altered.
    await expect(env.DB.prepare('DELETE FROM mailing_approvals WHERE mailing_id = ?').bind(id).run()).rejects.toThrow();
  });
  it('refuses a campaign of another brand', async () => {
    const camp = await post(OWNER, '/api/marketing/campaigns', { name: 'ZZTEST Law Girl campaign', brand: 'Law Girl', ownerId: (await get(OWNER, '/api/me')).data.member?.id ?? (await get(OWNER, '/api/me')).data.id, currency: 'CAD' });
    expect(camp.status, JSON.stringify(camp.data)).toBe(201);
    expect((await post(OWNER, '/api/email/mailings', mailing('kitchen', { campaignId: camp.data.id }))).status).toBe(400);
    expect((await post(OWNER, '/api/email/mailings', mailing('lawgirl', { campaignId: camp.data.id }))).status).toBe(201);
  });
});

describe('the send-time gate', () => {
  it('skips a directory contact without approved evidence, with the reason, and needs relevance for published addresses', async () => {
    await setSender('mitigate');
    const dir = await post(OWNER, '/api/email/directories', { brand: 'mitigate', name: 'Ontario adjusters (synthetic)', sourceSummary: 'Public association listing' });
    expect(dir.status).toBe(201);
    // Published addresses need a source link, the no-solicitation check and a relevance note.
    const pub = { basis: 'implied_published', consentSource: 'Listed on a public association page', directoryId: dir.data.id, organizationType: 'Adjuster', industry: 'Insurance' };
    expect((await addPerson(OWNER, 'mitigate', { ...pub, email: 'adj.one@example.test' })).status).toBe(400);
    const full = { ...pub, sourceUrl: 'https://association.example/members', noSolicitationChecked: true, relevanceNote: 'Insurance risk updates relate to their adjusting work' };
    const a = await addPerson(OWNER, 'mitigate', { ...full, email: 'adj.one@example.test' });
    expect(a.status, JSON.stringify(a.data)).toBe(201);
    expect(a.data.review).toBe(true);
    await addPerson(OWNER, 'mitigate', { email: 'express.mit@example.test' });
    const m = await post(OWNER, '/api/email/mailings', mailing('mitigate'));
    let d = await detail(m.data.id);
    expect(d.audienceDetail).toMatchObject({ matched: 2, eligible: 1 });
    expect(d.audienceDetail.blocked).toEqual([{ reason: 'Consent evidence not approved', count: 1 }]);
    // A reviewer approves the evidence; the mailing still has to be relevant to their business role.
    const q = await get(OWNER, `/api/email/review?brand=mitigate&directory=${dir.data.id}`);
    expect(q.data.items.map((x: Json) => x.email)).toEqual(['adj.one@example.test']);
    expect((await post(OWNER, '/api/email/review', { brand: 'mitigate', action: 'approve', ids: [a.data.id] })).data.changed).toBe(1);
    d = await detail(m.data.id);
    expect(d.audienceDetail.blocked).toEqual([{ reason: 'Not relevant to their business role', count: 1 }]);
    await patch(OWNER, `/api/email/mailings/${m.data.id}`, { ...mailing('mitigate'), relevance: ['adjuster'], rev: d.mailing.rev });
    expect((await detail(m.data.id)).audienceDetail).toMatchObject({ matched: 2, eligible: 2 });
    // Sent: the evidence relied on is recorded with each message.
    const rv = await approve(m.data.id);
    expect((await post(OWNER, `/api/email/mailings/${m.data.id}/send`, { rev: rv })).status).toBe(200);
    await runScheduler(env);
    const row = await env.DB.prepare('SELECT status, basis, evidence_id FROM mailing_recipients WHERE mailing_id = ? AND email = ?').bind(m.data.id, 'adj.one@example.test').first<Json>();
    expect(row).toMatchObject({ status: 'Sent', basis: 'implied_published' });
    expect(row!.evidence_id).toBeTruthy();
    // The consent log can't be altered.
    await expect(env.DB.prepare("UPDATE consent_log SET change = 'x' WHERE subscriber_id = ?").bind(a.data.id).run()).rejects.toThrow();
  });
  it('blocks per brand, applies the frequency cap, and skips addresses that failed checks', async () => {
    await setSender('holdings');
    for (const e of ['h1', 'h2', 'h3', 'h4']) await addPerson(OWNER, 'holdings', { email: `${e}.gate@example.test` });
    await post(OWNER, '/api/email/suppressions', { email: 'h2.gate@example.test', brand: 'holdings', detail: 'Asked not to hear from Holdings' });
    await env.DB.prepare("UPDATE subscribers SET email_status = 'Invalid' WHERE email = 'h3.gate@example.test'").run();
    const m1 = await post(OWNER, '/api/email/mailings', mailing('holdings'));
    await post(OWNER, `/api/email/mailings/${m1.data.id}/send`, { rev: await approve(m1.data.id) });
    await runScheduler(env);
    const m2 = await post(OWNER, '/api/email/mailings', mailing('holdings', { name: 'Second' }));
    const reasons = Object.fromEntries(((await detail(m2.data.id)).audienceDetail.blocked as Json[]).map(x => [x.reason, x.count]));
    expect(reasons).toMatchObject({ 'Blocked for this brand': 1, 'Address failed checks': 1, 'Emailed by this brand too recently': 2 });
    // The brand block doesn't affect other brands.
    expect((await addPerson(OWNER, 'solterra', { email: 'h2.gate@example.test' })).status).toBe(201);
    expect((await addPerson(OWNER, 'holdings', { email: 'h2.gate@example.test' })).status).toBe(409);
  });
});

describe('unsubscribing', () => {
  it('one-click from Law Girl stops the next Law Girl mailing only, and updates the marketing contact when no list is left', async () => {
    await setSender('lawgirl');
    await setSender('jdco');
    await addPerson(OWNER, 'lawgirl', { email: 'both.lists@example.test' });
    await addPerson(OWNER, 'jdco', { email: 'both.lists@example.test' });
    const m = await post(OWNER, '/api/email/mailings', mailing('lawgirl'));
    await post(OWNER, `/api/email/mailings/${m.data.id}/send`, { rev: await approve(m.data.id) });
    const before = outbox.length;
    await runScheduler(env);
    const msg = outbox.slice(before).find(o => o.to === 'both.lists@example.test')!;
    expect(msg.tags).toMatchObject({ brand: 'lawgirl', mailing: m.data.id });
    const url = /^List-Unsubscribe: <([^>]+)>/m.exec(msg.raw)![1];
    expect(url).toMatch(/\/u\/k1\./);
    expect((await app.request(url, { method: 'POST', body: 'List-Unsubscribe=One-Click', headers: { 'content-type': 'application/x-www-form-urlencoded' } }, env)).status).toBe(200);
    const status = async (b: string) => (await get(OWNER, `/api/email/lists/${b}/subscribers?q=both.lists`)).data.subscribers[0].status;
    expect(await status('lawgirl')).toBe('Unsubscribed');
    expect(await status('jdco')).toBe('Subscribed');
    const next = await post(OWNER, '/api/email/mailings', mailing('lawgirl', { name: 'Next' }));
    expect((await detail(next.data.id)).audienceDetail.blocked).toEqual(expect.arrayContaining([{ reason: 'Unsubscribed', count: 1 }]));
    const sid = (await get(OWNER, '/api/email/lists/jdco/subscribers?q=both.lists')).data.subscribers[0].id;
    const log = (await get(OWNER, `/api/email/subscribers/${sid}?brand=lawgirl`)).data.log as Json[];
    expect(log[0]).toMatchObject({ change: 'unsubscribed', source: 'one_click', mailingId: m.data.id });
  });
  it('marks a linked marketing contact Unsubscribed once they are on no list', async () => {
    const c = await post(OWNER, '/api/marketing/contacts', { name: 'Mia Synthetic', email: 'mia.sync@example.test', brands: ['CBPLA'], emailPermission: 'Granted', permissionDate: today(), permissionEvidence: 'Signed up at the booth', source: 'Event' });
    expect(c.status, JSON.stringify(c.data)).toBe(201);
    expect((await post(OWNER, '/api/email/lists/cbpla/from-contacts', {})).status).toBe(400); // the consent basis must be chosen
    const r = await post(OWNER, '/api/email/lists/cbpla/from-contacts', { basis: 'express_written' });
    expect(r.data.added).toBeGreaterThanOrEqual(1);
    const s = (await get(OWNER, '/api/email/lists/cbpla/subscribers?q=mia.sync')).data.subscribers[0];
    expect(s.consentBasis).toBe('express_written');
    await post(OWNER, `/api/email/lists/cbpla/subscribers/${s.id}/unsubscribe`);
    const contact = await env.DB.prepare('SELECT email_permission FROM mk_contacts WHERE id = ?').bind(c.data.id).first<Json>();
    expect(contact!.email_permission).toBe('Unsubscribed');
  });
  it('keeps old links working through key rotation', async () => {
    const p = { subscriberId: 'sub-x', brand: 'lawgirl', mailingId: 'm-x' };
    const tok = await unsubscribeToken(env, p);
    expect(tok.startsWith('k1.')).toBe(true);
    const rotated = { ...env, EMAIL_SIGNING_SECRET: 'a-brand-new-secret-0123456789', EMAIL_SIGNING_KEY_ID: 'k2', EMAIL_SIGNING_OLD_KEYS: `k1:${env.EMAIL_SIGNING_SECRET}` };
    expect(await readUnsubscribeToken(rotated, tok)).toEqual(p);
    expect((await unsubscribeToken(rotated, p)).startsWith('k2.')).toBe(true);
    expect(await readUnsubscribeToken({ ...env, EMAIL_SIGNING_SECRET: 'a-brand-new-secret-0123456789' }, tok)).toBeNull();
    expect(await readUnsubscribeToken(env, tok.replace('k1.', 'k9.'))).toBeNull();
  });
});

describe('preference centre', () => {
  it('shows only that brand, saves details, unsubscribes and resubscribes with evidence', async () => {
    await addPerson(OWNER, 'kitchen', { email: 'pref.person@example.test', firstName: 'Pat' });
    await addPerson(OWNER, 'publishing', { email: 'pref.person@example.test' });
    const sid = (await get(OWNER, '/api/email/lists/kitchen/subscribers?q=pref.person')).data.subscribers[0].id;
    const url = `http://localhost/p/${await unsubscribeToken(env, { subscriberId: sid, brand: 'kitchen', mailingId: '' })}`;
    const page = await (await app.request(url, {}, env)).text();
    expect(page).toContain('JD in the Kitchen email preferences');
    expect(page).not.toContain('JD Publishing');
    const form = (body: Record<string, string>) => app.request(url, { method: 'POST', body: new URLSearchParams(body).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } }, env);
    expect(await (await form({ action: 'update', firstName: 'Patricia', lastName: 'Synthetic', company: '<b>Co</b>' })).text()).toContain('&lt;b&gt;Co&lt;/b&gt;');
    await form({ action: 'unsubscribe' });
    const status = async (b: string) => (await get(OWNER, `/api/email/lists/${b}/subscribers?q=pref.person`)).data.subscribers[0];
    expect((await status('kitchen')).status).toBe('Unsubscribed');
    expect((await status('publishing')).status).toBe('Subscribed');
    await form({ action: 'resubscribe' });
    expect(await status('kitchen')).toMatchObject({ status: 'Subscribed', consentBasis: 'express_written', firstName: 'Patricia' });
    const ev = (await get(OWNER, `/api/email/subscribers/${sid}?brand=kitchen`)).data.evidence[0];
    expect(ev).toMatchObject({ method: 'preference_centre', basis: 'express_written' });
    expect(ev.requestWording).toMatch(/Yes, send me emails from JD in the Kitchen/);
  });
});

describe('Amazon SES notifications', () => {
  it('rejects forged or unsigned messages and records a real one once, even if delivered twice', async () => {
    await setSender('publishing');
    await addPerson(OWNER, 'publishing', { email: 'ses.events@example.test' });
    const m = await post(OWNER, '/api/email/mailings', mailing('publishing'));
    await post(OWNER, `/api/email/mailings/${m.data.id}/send`, { rev: await approve(m.data.id) });
    await runScheduler(env);
    const pid = (await env.DB.prepare('SELECT provider_id FROM mailing_recipients WHERE mailing_id = ? AND email = ?').bind(m.data.id, 'ses.events@example.test').first<{ provider_id: string }>())!.provider_id;
    const bounce = { eventType: 'Bounce', mail: { messageId: pid }, bounce: { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: 'ses.events@example.test' }] } };
    // Unsigned, signed with another key, tampered, or with a certificate from elsewhere: all refused.
    const unsigned = sns(bounce); delete unsigned.Signature;
    expect((await hook(unsigned)).status).toBe(403);
    expect((await hook(sns(bounce, {}, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey))).status).toBe(403);
    const tampered = sns(bounce); tampered.Message = tampered.Message.replace('ses.events', 'someone.else');
    expect((await hook(tampered)).status).toBe(403);
    clearSnsCache();
    expect((await hook(sns(bounce, { SigningCertURL: 'https://evil.example/sns.pem' }))).status).toBe(403);
    expect((await hook(sns(bounce, { Timestamp: new Date(Date.now() - 3 * 86_400_000).toISOString() }))).status).toBe(403);
    expect((await get(OWNER, `/api/email/mailings/${m.data.id}`)).data.mailing.bounceCount).toBe(0);
    // A real one, delivered twice, counts once.
    const real = sns(bounce);
    expect(await (await hook(real)).text()).toBe('Processed bounce');
    expect(await (await hook(real)).text()).toBe('Processed duplicate');
    expect((await get(OWNER, `/api/email/mailings/${m.data.id}`)).data.mailing.bounceCount).toBe(1);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM email_events WHERE id = ?').bind(real.MessageId).first<{ n: number }>())!.n).toBe(1);
  });
  it('counts deliveries and unique clickers, and reports links', async () => {
    await setSender('cbpla');
    await addPerson(OWNER, 'cbpla', { email: 'clicker@example.test' });
    const m = await post(OWNER, '/api/email/mailings', mailing('cbpla'));
    await post(OWNER, `/api/email/mailings/${m.data.id}/send`, { rev: await approve(m.data.id) });
    await runScheduler(env);
    const pid = (await env.DB.prepare('SELECT provider_id FROM mailing_recipients WHERE mailing_id = ?').bind(m.data.id).first<{ provider_id: string }>())!.provider_id;
    await hook(sns({ eventType: 'Delivery', mail: { messageId: pid }, delivery: { timestamp: new Date().toISOString() } }));
    for (let i = 0; i < 2; i++) await hook(sns({ eventType: 'Click', mail: { messageId: pid }, click: { link: 'https://sample-brand.example/checklist?who=clicker@example.test&utm_source=email', timestamp: new Date().toISOString() } }));
    const r = (await get(OWNER, `/api/email/mailings/${m.data.id}/report`)).data;
    expect(r.totals).toMatchObject({ sent: 1, delivered: 1, clicked: 1 });
    expect(r.links[0]).toMatchObject({ url: 'https://sample-brand.example/checklist?utm_source=email', clicks: 2, people: 1 });
  });
});

describe('segments', () => {
  it('compiles rules on whitelisted fields only, treats values as data, and refuses loops', async () => {
    for (const [e, prov, title] of [['s1', 'ON', 'Senior Adjuster'], ['s2', 'AB', 'Broker'], ['s3', 'ON', 'Broker']] as const)
      await addPerson(OWNER, 'regulate', { email: `${e}.seg@example.test`, province: prov, jobTitle: title });
    const preview = (rules: unknown) => post(OWNER, '/api/email/segments/preview', { brand: 'regulate', rules });
    expect((await preview({ all: [{ kind: 'text', field: 'province', op: 'is', value: 'on' }, { kind: 'text', field: 'job_title', op: 'contains', value: 'adjust' }] })).data.matched).toBe(1);
    expect((await preview({ any: [{ kind: 'text', field: 'province', op: 'in', value: ['AB', 'BC'] }, { kind: 'text', field: 'job_title', op: 'starts_with', value: 'senior' }] })).data.sample).toEqual(['s1.seg@example.test', 's2.seg@example.test']);
    // Injection attempts are just text that matches nothing.
    for (const v of ["ON' OR 1=1 --", "x'); DROP TABLE subscribers; --", '%'])
      expect((await preview({ kind: 'text', field: 'province', op: 'is', value: v })).data.matched, v).toBe(0);
    expect((await preview({ kind: 'text', field: 'province) OR (1=1', op: 'is', value: 'ON' })).status).toBe(400);
    expect((await preview({ kind: 'text', field: 'province', op: 'LIKE', value: 'ON' })).status).toBe(400);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM subscribers').first<{ n: number }>())!.n).toBeGreaterThan(0);
    // Segments can use other segments, but not themselves.
    const on = await post(OWNER, '/api/email/segments', { brand: 'regulate', name: 'Ontario', rules: { kind: 'text', field: 'province', op: 'is', value: 'ON' } });
    const brokers = await post(OWNER, '/api/email/segments', { brand: 'regulate', name: 'Ontario brokers', rules: { all: [{ kind: 'member', field: 'segment', op: 'in', value: [on.data.id] }, { kind: 'text', field: 'job_title', op: 'is', value: 'broker' }] } });
    expect((await preview({ kind: 'member', field: 'segment', op: 'in', value: [brokers.data.id] })).data.sample).toEqual(['s3.seg@example.test']);
    const seg = (await get(OWNER, '/api/email/segments?brand=regulate')).data.segments.find((x: Json) => x.id === on.data.id);
    expect((await put(OWNER, `/api/email/segments/${on.data.id}`, { name: 'Ontario', rules: { kind: 'member', field: 'segment', op: 'in', value: [brokers.data.id] }, rev: seg.rev })).status).toBe(400);
    expect((await call(OWNER, 'DELETE', `/api/email/segments/${on.data.id}`)).status).toBe(409);
    // Another brand's segment can't be used.
    expect((await post(OWNER, '/api/email/segments/preview', { brand: 'lawgirl', rules: { kind: 'member', field: 'segment', op: 'in', value: [on.data.id] } })).status).toBe(400);
    // A mailing to the segment.
    const m = await post(OWNER, '/api/email/mailings', mailing('regulate', { audience: { segments: [brokers.data.id] } }));
    expect((await detail(m.data.id)).audienceDetail.matched).toBe(1);
  });
});

describe('imports', () => {
  it('dry-runs without writing, checks addresses, and lands published addresses in review with their directory', async () => {
    addressDeps.forceLookups = true;
    addressDeps.domainAcceptsMail = async d => d !== 'nomail.example';
    try {
      const dir = await post(OWNER, '/api/email/directories', { brand: 'solterra', name: 'Synthetic donors page' });
      const head = { brand: 'solterra', basis: 'implied_published', consentDate: today(), consentSource: 'Synthetic public page', directoryId: dir.data.id, relevanceNote: 'Foundation news for local charities', noSolicitationChecked: true, tag: 'Winter 2026' };
      const rows = [
        { email: 'imp.ok@example.test', sourceUrl: 'https://charities.example/list', industry: 'Charity' },
        { email: 'imp.nourl@example.test' },
        { email: 'imp.dead@nomail.example', sourceUrl: 'https://charities.example/list' },
        { email: 'info@example.test', sourceUrl: 'https://charities.example/list' },
      ];
      const dry = await post(OWNER, '/api/email/imports/dry-run', { ...head, index: 0, rows });
      expect(dry.data).toMatchObject({ newContacts: 2, addedToList: 2, skipped: 2, risky: 1, needsReview: 2 });
      expect(dry.data.reasons).toMatchObject({ 'Missing evidence: link to the page where the address is published': 1, 'Address failed checks': 1 });
      expect((await get(OWNER, '/api/email/lists/solterra/subscribers?q=imp.')).data.total).toBe(0);
      const imp = await post(OWNER, '/api/email/imports', { ...head, filename: 'synthetic.csv', totalRows: rows.length, attest: true });
      expect(imp.status, JSON.stringify(imp.data)).toBe(201);
      expect((await post(OWNER, `/api/email/imports/${imp.data.id}/chunks`, { index: 0, rows })).data).toMatchObject({ added: 2, skipped: 2 });
      const list = (await get(OWNER, `/api/email/lists/solterra/subscribers?directory=${dir.data.id}`)).data.subscribers as Json[];
      expect(list.map(s => s.email).sort()).toEqual(['imp.ok@example.test', 'info@example.test']);
      expect(list.find(s => s.email === 'imp.ok@example.test')).toMatchObject({ consentReview: 'Needs review', emailStatus: 'Valid', tags: ['Winter 2026'], industry: 'Charity' });
      expect(list.find(s => s.email === 'info@example.test')!.emailStatus).toBe('Risky');
    } finally { addressDeps.forceLookups = false; }
  });
});

describe('blocked addresses', () => {
  it('shows staff only blocks that concern their own brands', async () => {
    const staff = await addMember('blk', 'Member', ['marketing', 'kitchen']);
    await addPerson(OWNER, 'jdco', { email: 'private.block@example.test' });
    await post(OWNER, '/api/email/suppressions', { email: 'private.block@example.test', detail: 'Synthetic' });
    await post(OWNER, '/api/email/suppressions', { email: 'kitchen.only@example.test', brand: 'kitchen', detail: 'Synthetic' });
    const mine = ((await get(staff.email, '/api/email/suppressions')).data.suppressions as Json[]).map(s => s.email);
    expect(mine).toContain('kitchen.only@example.test');
    expect(mine).not.toContain('private.block@example.test');
    expect((await get(staff.email, '/api/email/overview')).data.suppressed).toBeNull();
    expect(((await get(OWNER, '/api/email/suppressions')).data.suppressions as Json[]).map(s => s.email)).toContain('private.block@example.test');
  });
});

describe('blocks', () => {
  const s = { brand: 'kitchen', fromName: 'JD in the Kitchen', fromEmail: 'news@sample.example', replyTo: '', postalAddress: '1 Sample St, Toronto ON', contactLine: 'hello@sample.example', logoUrl: '', accent: '#C14B8A', footerNote: '', legalName: 'Sample Kitchen Inc.' };
  it('renders every block, escapes text, and always adds the sender footer', () => {
    const blocks = [
      { type: 'heading', text: 'Hi {{first_name|there}} <script>', level: 2 }, { type: 'text', md: 'Some **bold** text.' }, { type: 'image', url: 'https://sample.example/a.png', alt: 'A "pie"', link: 'https://sample.example' },
      { type: 'button', text: 'Get the recipe', url: 'https://sample.example/r' }, { type: 'divider' }, { type: 'spacer', height: 20 },
    ] as const;
    const html = blocksToHtml([...blocks], { email: 'p@example.test', firstName: 'Pat', lastName: '', company: '' });
    expect(html).toContain('Hi Pat &lt;script&gt;');
    expect(html).toContain('alt="A &quot;pie&quot;"');
    expect(html).toMatch(/<a href="https:\/\/sample.example\/r"[^>]*>Get the recipe<\/a>/);
    const r = renderEmail(s, { subject: 'S', preheader: 'P', format: 'markdown', body: '', blocks: [...blocks] }, { email: 'p@example.test', firstName: 'Pat', lastName: '', company: '' }, { unsubscribe: 'https://x.example/u/t', preferences: 'https://x.example/p/t' });
    expect(r.html).toContain('JD in the Kitchen (Sample Kitchen Inc.)');
    expect(r.html).toContain('hello@sample.example');
    expect(r.html).toContain('https://x.example/p/t');
    expect(r.text).toContain('Preferences: https://x.example/p/t');
  });
  it('blocks images without alt text, image-only emails and non-https links', () => {
    const chk = (blocks: unknown[]) => checkMailing({ subject: 'Hello there', preheader: 'p', format: 'markdown', body: '', blocks: blocks as never }, s).filter(x => x.level === 'block').map(x => x.text).join(' ');
    expect(chk([{ type: 'text', md: 'Hello' }, { type: 'image', url: 'https://sample.example/a.png', alt: '' }])).toMatch(/alt text/);
    expect(chk([{ type: 'image', url: 'https://sample.example/a.png', alt: 'A' }])).toMatch(/only images/);
    expect(chk([{ type: 'text', md: 'Hello' }, { type: 'button', text: 'Go', url: 'http://sample.example' }])).toMatch(/https/);
    expect(chk([{ type: 'text', md: 'A proper paragraph.' }])).toBe('');
  });
});
