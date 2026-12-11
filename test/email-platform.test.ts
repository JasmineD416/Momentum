import { env } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { readImage } from '../src/worker/email/images';
import { outbox } from '../src/worker/email/mail';
import { effectiveLimit, feedMetrics } from '../src/worker/email/platform';
import { resetLimits } from '../src/worker/email/ratelimit';
import { runScheduler } from '../src/worker/email/scheduler';
import { merge } from '../src/shared/email';

// Email campaigns, Phase 2: images, custom fields, sign-up forms, circuit breaker, warm-up, calendar, analytics.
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
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
let seq = 0;
async function addMember(prefix: string, role: 'Member' | 'Administrator', divisions: string[]) {
  const email = `ep-${prefix}-${++seq}@example.test`;
  const r = await post(OWNER, '/api/members', { name: `${prefix} ${seq}`, email, role, divisions });
  expect(r.status).toBe(201);
  return email;
}
async function setSender(brand: string, extra: Json = {}) {
  const cur = (await get(OWNER, '/api/email/overview')).data.brands.find((b: Json) => b.id === brand).sender;
  const r = await put(OWNER, `/api/email/senders/${brand}`, { fromName: 'Sample Brand', fromEmail: 'news@sample-brand.example', postalAddress: '100 Sample Street, Toronto ON M5V 0A1', contactLine: 'hello@sample-brand.example', dailyLimit: 1000, ...extra, rev: cur?.rev });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  expect((await post(OWNER, `/api/email/senders/${brand}/check`)).status).toBe(200);
}
const addPerson = (brand: string, p: Json) => post(OWNER, `/api/email/lists/${brand}/subscribers`, { basis: 'express_written', consentDate: today(), consentSource: 'Synthetic sign-up form', ...p });
const detail = async (id: string) => (await get(OWNER, `/api/email/mailings/${id}`)).data;
async function approved(brand: string, extra: Json = {}) {
  const id = (await post(OWNER, '/api/email/mailings', {
    brand, name: 'Synthetic mailing', subject: 'Hello {{first_name}}', preheader: 'A short note', format: 'markdown',
    body: '# Hello {{first_name|there}}\n\nYour renewal date is {{custom.renewal_date|soon}}. Here is a short note with a few practical steps to prepare before winter weather arrives.\n\n[[Read more|https://sample-brand.example/x]]', ...extra,
  })).data.id as string;
  expect((await post(OWNER, `/api/email/mailings/${id}/submit`, { rev: (await detail(id)).mailing.rev })).status).toBe(200);
  const division = ((await get(OWNER, '/api/email/brands')).data.brands as Json[]).find(b => b.id === brand)!.division;
  const rv = await addMember(`rv-${brand}`, 'Administrator', ['marketing', division]);
  const a = await post(rv, `/api/email/mailings/${id}/approve`, { rev: (await detail(id)).mailing.rev });
  if (!a.data.approved) await post(OWNER, `/api/email/mailings/${id}/approve`, { rev: (await detail(id)).mailing.rev });
  return id;
}

// A PNG with a text chunk naming the author, and a JPEG with an EXIF (APP1) block holding GPS data.
function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length), v = new DataView(out.buffer);
  v.setUint32(0, data.length); out.set([...type].map(ch => ch.charCodeAt(0)), 4); out.set(data, 8);
  return out;
}
const enc = (s: string) => new TextEncoder().encode(s);
function png(w: number, h: number, withText = true) {
  const ihdr = new Uint8Array(13); new DataView(ihdr.buffer).setUint32(0, w); new DataView(ihdr.buffer).setUint32(4, h); ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), ...(withText ? [chunk('tEXt', enc('Author\0Sample Person'))] : []), chunk('IDAT', new Uint8Array([1, 2, 3])), chunk('IEND', new Uint8Array())];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  return all;
}
function jpeg(w: number, h: number) {
  const exif = enc('Exif\0\0GPS 43.65N 79.38W');
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, ...enc('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xe1, 0, exif.length + 2, ...exif,
    0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0, 0xff, 0xda, 0, 2, 9, 9, 9, 0xff, 0xd9]);
}
const upload = (brand: string, bytes: Uint8Array, q = '') => app.request(`/api/email/assets?brand=${brand}&name=Synthetic&alt=Sample${q}`,
  { method: 'POST', headers: { 'x-dev-user': OWNER, 'content-type': 'application/octet-stream', origin: 'http://localhost' }, body: bytes }, env);

beforeEach(async () => { resetLimits(); await get(OWNER, '/api/me'); });

describe('image library', () => {
  it('strips metadata and reads the size', () => {
    const p = readImage(png(600, 300))!;
    expect(p).toMatchObject({ type: 'image/png', width: 600, height: 300 });
    expect(new TextDecoder().decode(p.data)).not.toContain('Sample Person');
    const j = readImage(jpeg(800, 400))!;
    expect(j).toMatchObject({ type: 'image/jpeg', width: 800, height: 400 });
    expect(new TextDecoder().decode(j.data)).not.toContain('GPS');
    expect(readImage(enc('<svg onload=alert(1)>'))).toBeNull();
  });

  it('uploads, serves publicly with long caching, and keeps a repeat once', async () => {
    const r = await upload('lawgirl', png(640, 320), '&source=canva');
    expect(r.status).toBe(201);
    const a = (await r.json()) as Json;
    const path = new URL(a.url).pathname;
    const img = await app.request(path, {}, env);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(img.headers.get('cache-control')).toContain('immutable');
    expect(new TextDecoder().decode(new Uint8Array(await img.arrayBuffer()))).not.toContain('Sample Person');
    expect((await app.request(path.replace(/\/[0-9a-f]{16}\./, '/0000000000000000.'), {}, env)).status).toBe(404);
    expect(((await (await upload('lawgirl', png(640, 320))).json()) as Json).duplicate).toBe(true);
    expect((await upload('lawgirl', enc('not an image'))).status).toBe(415);
    const list = (await get(OWNER, '/api/email/assets?brand=lawgirl')).data.assets as Json[];
    expect(list[0]).toMatchObject({ width: 640, height: 320, source: 'canva', alt: 'Sample' });
    // Staff without the brand's division can't see or add images.
    const other = await addMember('img', 'Member', ['marketing', 'cbpla']);
    expect((await get(other, '/api/email/assets?brand=lawgirl')).status).toBe(403);
    // Archived images stay online for emails already sent.
    expect((await post(OWNER, `/api/email/assets/${a.id}/archive`)).status).toBe(200);
    expect((await app.request(path, {}, env)).status).toBe(200);
  });
});

describe('custom fields', () => {
  it('stores values per brand field, merges them and filters segments', async () => {
    expect((await put(OWNER, '/api/email/fields/cbpla', { fields: [{ key: 'renewal_date', label: 'Renewal date', type: 'date' }, { key: 'Bad Key', label: 'x' }] })).status).toBe(400);
    expect((await put(OWNER, '/api/email/fields/cbpla', { fields: [{ key: 'renewal_date', label: 'Renewal date', type: 'date' }, { key: 'member_level', label: 'Member level' }] })).status).toBe(200);
    const a = (await addPerson('cbpla', { email: 'cf.one@example.test', firstName: 'Cee' })).data.id;
    await addPerson('cbpla', { email: 'cf.two@example.test', firstName: 'Dee' });
    expect((await put(OWNER, `/api/email/subscribers/${a}/custom`, { brand: 'cbpla', values: { renewal_date: 'next year' } })).status).toBe(400);
    expect((await put(OWNER, `/api/email/subscribers/${a}/custom`, { brand: 'cbpla', values: { renewal_date: '2027-03-01', member_level: 'Gold' } })).status).toBe(200);
    expect((await get(OWNER, `/api/email/subscribers/${a}/custom?brand=cbpla`)).data.values).toEqual({ renewal_date: '2027-03-01', member_level: 'Gold' });

    const seg = (rules: Json) => post(OWNER, '/api/email/segments/preview', { brand: 'cbpla', rules });
    expect((await seg({ all: [{ kind: 'custom', field: 'member_level', op: 'is', value: 'gold' }] })).data.matched).toBe(1);
    expect((await seg({ all: [{ kind: 'custom', field: 'renewal_date', op: 'before', value: '2027-06-01' }] })).data.matched).toBe(1);
    expect((await seg({ all: [{ kind: 'custom', field: 'member_level', op: 'is_empty' }] })).data.matched).toBe(1);
    expect((await seg({ all: [{ kind: 'custom', field: "x') OR 1=1 --", op: 'is', value: 'a' }] })).status).toBe(400);
    expect((await seg({ all: [{ kind: 'engagement', field: 'clicked', op: 'not_within_days', value: 90 }] })).data.matched).toBe(2);

    expect(merge('Renews {{custom.renewal_date|soon}}', { email: '', firstName: '', lastName: '', company: '', custom: { renewal_date: '2027-03-01' } })).toBe('Renews 2027-03-01');
    expect(merge('Renews {{custom.renewal_date|soon}}', { email: '', firstName: '', lastName: '', company: '' })).toBe('Renews soon');

    await setSender('cbpla');
    const id = await approved('cbpla');
    outbox.length = 0;
    expect((await post(OWNER, `/api/email/mailings/${id}/send`, { rev: (await detail(id)).mailing.rev })).status).toBe(200);
    await runScheduler(env);
    const mine = outbox.find(m => m.to === 'cf.one@example.test')!, theirs = outbox.find(m => m.to === 'cf.two@example.test')!;
    const body = (raw: string) => Buffer.from(raw.split('Content-Type: text/plain; charset=UTF-8')[1].split('\r\n\r\n')[1].split('--')[0].replace(/\s+/g, ''), 'base64').toString();
    expect(body(mine.raw)).toContain('Your renewal date is 2027-03-01');
    expect(body(theirs.raw)).toContain('Your renewal date is soon');
  });

  it('imports custom values for the brand’s own fields only', async () => {
    await put(OWNER, '/api/email/fields/kitchen', { fields: [{ key: 'favourite_dish', label: 'Favourite dish' }] });
    const imp = (await post(OWNER, '/api/email/imports', { brand: 'kitchen', basis: 'express_written', consentDate: today(), consentSource: 'Synthetic export', filename: 'x.csv', totalRows: 1, attest: true })).data.id;
    expect((await post(OWNER, `/api/email/imports/${imp}/chunks`, { index: 0, rows: [{ email: 'cf.import@example.test', custom: { favourite_dish: 'Biryani', secret_field: 'x' } }] })).data.added).toBe(1);
    const sid = (await get(OWNER, '/api/email/lists/kitchen/subscribers?q=cf.import')).data.subscribers[0].id;
    const raw = await env.DB.prepare('SELECT custom FROM subscribers WHERE id = ?').bind(sid).first<{ custom: string }>();
    expect(JSON.parse(raw!.custom)).toEqual({ favourite_dish: 'Biryani' });
  });
});

describe('sign-up forms', () => {
  const form = (id: string, fields: Record<string, string>, origin = 'https://lawgirl.example', ip = '203.0.113.5') => app.request(`http://localhost/f/${id}`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin, 'x-forwarded-for': ip, referer: 'https://lawgirl.example/newsletter' },
    body: new URLSearchParams({ _ts: String(Date.now() - 10_000), consent: 'yes', ...fields }).toString(),
  }, env);
  const pending = (email: string) => env.DB.prepare('SELECT COUNT(*) AS n FROM email_pending_optins WHERE email = ?').bind(email).first<{ n: number }>().then(r => Number(r?.n ?? 0));
  const tokenFrom = (to: string) => {
    const m = outbox.filter(x => x.to === to).pop()!;
    const html = Buffer.from(m.raw.split('Content-Type: text/plain; charset=UTF-8')[1].split('\r\n\r\n')[1].split('--')[0].replace(/\s+/g, ''), 'base64').toString();
    return html.match(/\/f\/confirm\/([A-Za-z0-9_-]+)/)![1];
  };

  it('records express consent only after the emailed link is confirmed', async () => {
    await setSender('lawgirl');
    const bad = await post(OWNER, '/api/email/forms', { brand: 'lawgirl', name: 'Newsletter', consentWording: 'Yes, send me the newsletter every month please.' });
    expect(bad.status).toBe(400);
    const wording = 'Yes, send me the Law Girl newsletter. I can unsubscribe at any time.';
    const r = await post(OWNER, '/api/email/forms', { brand: 'lawgirl', name: 'Newsletter', consentWording: wording, fields: ['firstName'], tags: ['website'], allowedOrigins: ['https://lawgirl.example'] });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const id = r.data.id;
    expect((await app.request(`http://localhost/f/${id}`, {}, env)).status).toBe(200);

    expect((await form(id, { email: 'fs.one@example.test' }, 'https://elsewhere.example')).status).toBe(403);
    expect((await form(id, { email: 'fs.bot@example.test', website: 'http://spam.example' })).status).toBe(200);
    expect((await form(id, { email: 'fs.fast@example.test', _ts: String(Date.now()) })).status).toBe(200);
    expect(await pending('fs.bot@example.test')).toBe(0);
    expect(await pending('fs.fast@example.test')).toBe(0);
    expect((await form(id, { email: 'fs.one@example.test', consent: '' })).status).toBe(400);

    outbox.length = 0;
    const ok = await form(id, { email: 'FS.One@example.test', firstName: 'Effie' });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('Check your email');
    expect(await pending('fs.one@example.test')).toBe(1);
    const token = tokenFrom('fs.one@example.test');
    // Not subscribed yet, and opening the link (a mail scanner) doesn't subscribe either.
    expect((await get(OWNER, '/api/email/lists/lawgirl/subscribers?q=fs.one')).data.total).toBe(0);
    expect((await app.request(`http://localhost/f/confirm/${token}`, {}, env)).status).toBe(200);
    expect((await get(OWNER, '/api/email/lists/lawgirl/subscribers?q=fs.one')).data.total).toBe(0);

    const conf = await app.request(`http://localhost/f/confirm/${token}`, { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.9' } }, env);
    expect(await conf.text()).toContain('You’re subscribed');
    await app.request(`http://localhost/f/confirm/${token}`, { method: 'POST' }, env);
    const s = (await get(OWNER, '/api/email/lists/lawgirl/subscribers?q=fs.one')).data.subscribers[0];
    expect(s).toMatchObject({ firstName: 'Effie', status: 'Subscribed', consentBasis: 'express_written', tags: ['website'] });
    const d = (await get(OWNER, `/api/email/subscribers/${s.id}?brand=lawgirl`)).data;
    expect(d.evidence).toHaveLength(1);
    expect(d.evidence[0]).toMatchObject({ requestWording: wording, ip: '203.0.113.9', method: 'signup_form' });
    expect(d.evidence[0].notes).toContain('203.0.113.5');
    expect((await get(OWNER, `/api/email/forms/${id}`)).data.form).toMatchObject({ submittedCount: 1, confirmedCount: 1 });
  });

  it('answers the same way for blocked addresses and limits repeated sign-ups', async () => {
    await setSender('lawgirl');
    const id = (await post(OWNER, '/api/email/forms', { brand: 'lawgirl', name: 'Second', consentWording: 'Yes, email me from Law Girl. I can unsubscribe at any time.', allowedOrigins: ['https://lawgirl.example'] })).data.id;
    await post(OWNER, '/api/email/suppressions', { email: 'fs.blocked@example.test', brand: '' });
    outbox.length = 0;
    const r = await form(id, { email: 'fs.blocked@example.test' }, undefined, '203.0.113.20');
    expect(await r.text()).toContain('Check your email');
    expect(outbox).toHaveLength(0);
    let last = 200;
    for (let i = 0; i < 11; i++) last = (await form(id, { email: `fs.many${i}@example.test` }, undefined, '203.0.113.21')).status;
    expect(last).toBe(429);
  });
});

describe('circuit breaker, warm-up and rate limits', () => {
  it('stops a new mailing when the brand’s complaints pass 0.1% until the Owner allows it', async () => {
    await setSender('publishing');
    await addPerson('publishing', { email: 'cb.reader@example.test' });
    const db = env.DB, t = new Date().toISOString();
    await db.prepare("INSERT INTO mailings (id, brand, name, status, created_at, updated_at, started_at) VALUES ('cb-old', 'publishing', 'Old synthetic', 'Sent', ?, ?, ?)").bind(t, t, t).run();
    await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150)
      INSERT INTO subscribers (id, email, created_at, updated_at) SELECT 'cb-s' || i, 'cb' || i || '@example.test', ?, ? FROM n`).bind(t, t).run();
    await db.prepare(`INSERT INTO mailing_recipients (id, mailing_id, subscriber_id, email, status, sent_at, complained)
      SELECT 'cb-r' || substr(id, 5), 'cb-old', id, email, 'Sent', ?, CASE WHEN id IN ('cb-s1', 'cb-s2') THEN 1 ELSE 0 END FROM subscribers WHERE id LIKE 'cb-s%'`).bind(t).run();
    const id = await approved('publishing');
    const d = await detail(id);
    expect(d.breaker).toMatchObject({ tripped: true, complaints: 2, canOverride: true });
    const s = await post(OWNER, `/api/email/mailings/${id}/send`, { rev: d.mailing.rev });
    expect(s.status).toBe(409);
    expect(s.data.error).toContain('above 0.1%');
    const admin = await addMember('cb', 'Administrator', ['marketing', 'publishing']);
    expect((await post(admin, `/api/email/mailings/${id}/breaker-override`, { rev: d.mailing.rev, reason: 'List cleaned last week' })).status).toBe(403);
    expect((await post(OWNER, `/api/email/mailings/${id}/breaker-override`, { rev: d.mailing.rev, reason: 'List cleaned last week' })).status).toBe(200);
    expect((await post(OWNER, `/api/email/mailings/${id}/send`, { rev: (await detail(id)).mailing.rev })).status).toBe(200);
  });

  it('grows the daily limit week by week up to the sender’s maximum', () => {
    const s = { daily_limit: 5000, warmup_plan: JSON.stringify({ startDate: '2027-01-04', firstDay: 200, growth: 2 }) };
    expect(effectiveLimit(s, '2027-01-01')).toBe(200);
    expect(effectiveLimit(s, '2027-01-04')).toBe(200);
    expect(effectiveLimit(s, '2027-01-11')).toBe(400);
    expect(effectiveLimit(s, '2027-01-25')).toBe(1600);
    expect(effectiveLimit(s, '2027-06-01')).toBe(5000);
    expect(effectiveLimit({ daily_limit: 300, warmup_plan: '' }, '2027-01-01')).toBe(300);
  });

  it('saves a warm-up plan with the sender and shows today’s limit', async () => {
    await setSender('holdings', { dailyLimit: 3000, warmup: { startDate: today(), firstDay: 150, growth: 2 } });
    const b = (await get(OWNER, '/api/email/overview')).data.brands.find((x: Json) => x.id === 'holdings');
    expect(b).toMatchObject({ dailyLimit: 150, maxDailyLimit: 3000 });
    expect(b.sender.warmup).toMatchObject({ firstDay: 150 });
  });

  it('limits repeated hits on the unsubscribe page', async () => {
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await app.request('http://localhost/u/k1.bad.token', { headers: { 'x-forwarded-for': '198.51.100.7' } }, env)).status;
    expect(last).toBe(429);
    expect((await app.request('http://localhost/u/k1.bad.token', { headers: { 'x-forwarded-for': '198.51.100.8' } }, env)).status).toBe(400);
  });
});

describe('calendar, analytics and templates', () => {
  it('shows scheduled mailings by day and totals by brand, and feeds the Command Centre', async () => {
    await setSender('plstack');
    await addPerson('plstack', { email: 'cal.one@example.test' });
    const id = await approved('plstack');
    const when = new Date(Date.now() + 3 * 86400_000);
    expect((await post(OWNER, `/api/email/mailings/${id}/send`, { rev: (await detail(id)).mailing.rev, scheduledAt: when.toISOString() })).status).toBe(200);
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(when);
    const cal = (await get(OWNER, `/api/email/calendar?from=${today()}&to=${day}`)).data.mailings as Json[];
    expect(cal.find(m => m.id === id)).toMatchObject({ day, status: 'Scheduled' });
    expect((await get(OWNER, '/api/email/calendar?from=2027-01-01&to=2027-12-31')).status).toBe(400);
    const staff = await addMember('cal', 'Member', ['marketing', 'kitchen']);
    expect(((await get(staff, `/api/email/calendar?from=${today()}&to=${day}`)).data.mailings as Json[]).some(m => m.id === id)).toBe(false);

    await env.DB.prepare("UPDATE mailings SET status = 'Sent', started_at = ?, sent_count = 40, delivered_count = 38, click_count = 5 WHERE id = ?").bind(new Date().toISOString(), id).run();
    const a = (await get(OWNER, '/api/email/analytics?brand=plstack')).data.brands[0];
    expect(a.last30).toMatchObject({ sent: 40, delivered: 38, clicked: 5 });
    expect(a.byMonth.at(-1)).toMatchObject({ sent: 40 });
    const n = await feedMetrics(env);
    expect(n).toBeGreaterThan(0);
    await feedMetrics(env);
    const rows = await env.DB.prepare("SELECT metric, value FROM mc_metrics WHERE source = 'Momentum email' AND metric = 'Emails sent' AND value = 40").all();
    expect(rows.results).toHaveLength(1);
  });

  it('restores an earlier template version as a new draft', async () => {
    const id = (await post(OWNER, '/api/email/templates', { brand: 'lawgirl', name: 'Synthetic template', blocks: [{ type: 'text', md: 'First version' }] })).data.id;
    const t1 = (await get(OWNER, `/api/email/templates/${id}`)).data.template;
    await put(OWNER, `/api/email/templates/${id}`, { name: 'Synthetic template', blocks: [{ type: 'text', md: 'Second version' }], rev: t1.rev });
    const t2 = (await get(OWNER, `/api/email/templates/${id}`)).data.template;
    const r = await post(OWNER, `/api/email/templates/${id}/restore`, { version: 1, rev: t2.rev });
    expect(r.data.version).toBe(3);
    const t3 = (await get(OWNER, `/api/email/templates/${id}`)).data;
    expect(t3.template).toMatchObject({ version: 3, status: 'Draft', blocks: [{ type: 'text', md: 'First version' }] });
    expect(t3.versions.map((v: Json) => v.version)).toEqual([3, 2, 1]);
  });
});
