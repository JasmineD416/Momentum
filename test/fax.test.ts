import { generateKeyPairSync, sign } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { beforeAll, describe, expect, it } from 'vitest';
import { outbox } from '../src/worker/email/mail';
import { toE164 } from '../src/worker/fax/core';
import { runFaxScheduler, signedMediaUrl } from '../src/worker/fax/engine';
import { app } from '../src/worker/index';
import { env as baseEnv } from './env';

// Made-up people, organizations and numbers only. The simulated carrier decides results from the last four digits.
const env = { ...baseEnv, FAX_PROVIDER: 'simulated', FAX_MEDIA_SECRET: 'test-fax-media-secret-0123456789abcdef' };
const OWNER = 'owner@example.test';
const INTAKE = 'fx-ivy@example.test';
const STAFF = 'fx-sam@example.test';
const OTHER = 'fx-oli@example.test';
const OUTSIDER = 'fx-nofirm@example.test';
type Json = Record<string, any>;
const ids: Record<string, string> = {};

async function call(user: string, method: string, path: string, body?: unknown, raw?: { bytes: Uint8Array; name: string }) {
  const headers: Record<string, string> = { 'x-dev-user': user, origin: 'http://localhost' };
  let payload: Uint8Array | string | undefined;
  if (raw) { headers['content-type'] = 'application/octet-stream'; headers['x-file-name'] = encodeURIComponent(raw.name); payload = raw.bytes; }
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await app.request(path, { method, headers, body: payload }, env);
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? ((await res.json()) as Json) : ({ bytes: new Uint8Array(await res.arrayBuffer()), type } as Json);
  return { status: res.status, data };
}
async function pdf(pages: number) {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage([612, 792]).drawText(`Synthetic test page ${i + 1}`, { x: 72, y: 700, size: 14 });
  return d.save();
}
/** Wait for any background run, then run once more at the given time. */
async function run(now = new Date()) { await runFaxScheduler(env); return runFaxScheduler(env, now); }
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

async function draftAndSend(user: string, to: string, pages = 2, extra: Json = {}) {
  const d = await call(user, 'POST', '/api/faxes', { toNumber: to, organization: 'Sample Insurer Ltd', attention: 'Claims', subject: 'Test subject', message: 'Please see attached.', ...extra });
  expect(d.status).toBe(201);
  expect((await call(user, 'POST', `/api/faxes/${d.data.id}/documents`, undefined, { bytes: await pdf(pages), name: 'letter.pdf' })).status).toBe(201);
  const check = (await call(user, 'GET', `/api/faxes/${d.data.id}/check`)).data;
  expect(check.problems).toEqual([]);
  const rev = (await call(user, 'GET', `/api/faxes/${d.data.id}`)).data.fax.rev;
  const sent = await call(user, 'POST', `/api/faxes/${d.data.id}/send`, { rev, confirm: { toNumber: check.toNumber, pages: check.pages, matterId: check.matterId } });
  expect(sent.status).toBe(200);
  return d.data.id as string;
}
const getFax = async (user: string, id: string) => (await call(user, 'GET', `/api/faxes/${id}`)).data;

beforeAll(async () => {
  ids[OWNER] = (await call(OWNER, 'GET', '/api/me')).data.member.id;
  for (const [email, name, divisions] of [[INTAKE, 'Ivy Sample', ['jdco']], [STAFF, 'Sam Sample', ['jdco']], [OTHER, 'Oli Sample', ['jdco']], [OUTSIDER, 'Nia Sample', []]] as const) {
    const r = await call(OWNER, 'POST', '/api/members', { name, email, role: 'Member', divisions });
    expect(r.status).toBe(201);
    ids[email] = r.data.id;
  }
  const s = (await call(OWNER, 'GET', '/api/fax/settings')).data;
  const put = await call(OWNER, 'PUT', '/api/fax/settings', { ...s.settings, faxNumber: '416 555 0100', intakeMemberIds: [ids[INTAKE]], managementEmails: ['management@example.test'], rev: s.settings.rev });
  expect(put.status).toBe(200);
});

describe('Fax numbers', () => {
  it('normalizes Canadian, US and international numbers and refuses the rest', () => {
    expect(toE164('416-555-0101')).toBe('+14165550101');
    expect(toE164('1 (416) 555 0101')).toBe('+14165550101');
    expect(toE164('+44 20 7946 0000')).toBe('+442079460000');
    expect(toE164('0044 20 7946 0000')).toBe('+442079460000');
    expect(toE164('555-0101')).toBe('');
    expect(toE164('016-555-0101')).toBe('');
    expect(toE164('+1 416 555 01')).toBe('');
  });
});

describe('Fax Centre access', () => {
  it('needs JD Law access, and keeps settings and reports to management', async () => {
    expect((await call(OUTSIDER, 'GET', '/api/fax/meta')).status).toBe(403);
    expect((await call(STAFF, 'GET', '/api/fax/meta')).data.role).toBe('staff');
    expect((await call(INTAKE, 'GET', '/api/fax/meta')).data.role).toBe('intake');
    expect((await call(STAFF, 'GET', '/api/fax/settings')).status).toBe(403);
    expect((await call(INTAKE, 'GET', '/api/fax/reports')).status).toBe(403);
    expect((await call(OWNER, 'GET', '/api/fax/meta')).data).toMatchObject({ role: 'management', providerReady: true, faxNumber: '+14165550100' });
  });
});

describe('Sending', () => {
  it('checks the fax before sending, sends the exact combined PDF and records delivery', async () => {
    outbox.length = 0;
    const d = (await call(STAFF, 'POST', '/api/faxes', { toNumber: '555', organization: '', subject: '' })).data;
    const problems = (await call(STAFF, 'GET', `/api/faxes/${d.id}/check`)).data.problems as string[];
    expect(problems.join(' ')).toMatch(/organization.*subject.*valid fax number.*document/s);
    // Files that can't be used get a clear message: a fake .docx, a converter that isn't installed, a broken TIFF, an unknown type.
    expect((await call(STAFF, 'POST', `/api/faxes/${d.id}/documents`, undefined, { bytes: new TextEncoder().encode('not really word'), name: 'letter.docx' })).data.error).toMatch(/isn’t a valid \.docx/);
    const noConverter = { ...env, OFFICE_CONVERTER: 'momentum-no-such-converter' };
    const r = await app.request(`/api/faxes/${d.id}/documents`, { method: 'POST', headers: { 'x-dev-user': STAFF, origin: 'http://localhost', 'content-type': 'application/octet-stream', 'x-file-name': 'letter.docx' }, body: new TextEncoder().encode('PK\u0003\u0004word') }, noConverter);
    expect(((await r.json()) as Json).error).toMatch(/Save the file as PDF/);
    expect((await call(STAFF, 'POST', `/api/faxes/${d.id}/documents`, undefined, { bytes: new Uint8Array([0x49, 0x49, 0x2a, 0, 1, 2]), name: 'scan.tif' })).status).toBe(415);
    expect((await call(STAFF, 'POST', `/api/faxes/${d.id}/documents`, undefined, { bytes: new TextEncoder().encode('GIF89a'), name: 'x.gif' })).status).toBe(415);
    // Someone else can't touch the draft, or even see it.
    expect((await call(OTHER, 'GET', `/api/faxes/${d.id}`)).status).toBe(404);

    const id = await draftAndSend(STAFF, '416-555-0101', 2);
    const sent = await getFax(STAFF, id);
    expect(sent.fax.pages).toBe(3);                         // cover sheet + 2
    expect(sent.fax.finalHash).toMatch(/^[0-9a-f]{64}$/);
    const doc = await call(STAFF, 'GET', `/api/faxes/${id}/pdf`);
    expect((await PDFDocument.load(doc.data.bytes)).getPageCount()).toBe(3);

    await run();
    const done = await getFax(STAFF, id);
    expect(done.fax.status).toBe('Delivered');
    expect(done.attempts).toHaveLength(1);
    expect(done.attempts[0]).toMatchObject({ status: 'Delivered', pagesSent: 3 });
    expect(done.events.map((e: Json) => e.eventType)).toEqual(['fax.queued', 'fax.sending.started', 'fax.delivered']);
    expect(outbox.filter(m => /Fax Delivered/.test(m.subject)).map(m => m.to).sort()).toEqual(['fx-sam@example.test', 'management@example.test']);
    // Once sent, it can't be edited; the confirmation PDF is available.
    expect((await call(STAFF, 'PATCH', `/api/faxes/${id}`, { toNumber: '4165550102', rev: done.fax.rev })).status).toBe(403);
    const conf = await call(STAFF, 'GET', `/api/faxes/${id}/confirmation`);
    expect(conf.data.type).toBe('application/pdf');
    // Visibility: the sender and management see it; another staff member doesn't; intake does.
    expect((await call(OTHER, 'GET', `/api/faxes/${id}`)).status).toBe(404);
    expect((await call(INTAKE, 'GET', `/api/faxes/${id}`)).status).toBe(200);
    expect(((await call(OTHER, 'GET', '/api/faxes?box=sent')).data.faxes as Json[]).some(f => f.id === id)).toBe(false);
  });

  it('refuses a send when anything changed after the check', async () => {
    const d = (await call(STAFF, 'POST', '/api/faxes', { toNumber: '4165550101', organization: 'Sample Clinic', subject: 'Records' })).data;
    await call(STAFF, 'POST', `/api/faxes/${d.id}/documents`, undefined, { bytes: await pdf(1), name: 'a.pdf' });
    const rev = (await getFax(STAFF, d.id)).fax.rev;
    const r = await call(STAFF, 'POST', `/api/faxes/${d.id}/send`, { rev, confirm: { toNumber: '+14165550101', pages: 5, matterId: null } });
    expect(r.status).toBe(409);
    expect((await getFax(STAFF, d.id)).fax.status).toBe('Draft');
  });

  it('retries a busy line twice, then fails and escalates', async () => {
    outbox.length = 0;
    const id = await draftAndSend(STAFF, '4165550001', 1);
    await run();
    let f = (await getFax(STAFF, id)).fax;
    expect(f).toMatchObject({ status: 'Retrying', failureCategory: 'busy', attempts: 1 });
    await run(later(6));
    expect((await getFax(STAFF, id)).fax).toMatchObject({ status: 'Retrying', attempts: 2 });
    await run(later(12));
    f = (await getFax(STAFF, id)).fax;
    expect(f).toMatchObject({ status: 'Failed', attempts: 3, failureCategory: 'busy' });
    expect(f.escalatedAt).toBeTruthy();
    await run(later(30));
    expect((await getFax(STAFF, id)).attempts).toHaveLength(3);     // no more automatic retries
    expect(outbox.filter(m => /Fax Failed \(final retry\)/.test(m.subject))).toHaveLength(2);
    // It stays in Failed until someone resolves it.
    expect(((await call(STAFF, 'GET', '/api/faxes?box=failed')).data.faxes as Json[]).some(x => x.id === id)).toBe(true);
    expect((await call(STAFF, 'POST', `/api/faxes/${id}/resolve`, { note: 'Sent by courier instead' })).status).toBe(200);
    expect(((await call(STAFF, 'GET', '/api/faxes?box=failed')).data.faxes as Json[]).some(x => x.id === id)).toBe(false);
  });

  it('does not retry a wrong number, and flags a partial transmission', async () => {
    const bad = await draftAndSend(STAFF, '4165550002', 1);
    const partial = await draftAndSend(STAFF, '4165550004', 2);
    await run();
    expect((await getFax(STAFF, bad)).fax).toMatchObject({ status: 'Failed', failureCategory: 'invalid_number', attempts: 1 });
    expect((await call(STAFF, 'POST', `/api/faxes/${bad}/retry`, {})).data.error).toMatch(/Duplicate as draft/);
    expect((await getFax(STAFF, partial)).fax).toMatchObject({ status: 'Failed', failureCategory: 'partial', pagesSent: 2 });
    // Duplicate as draft copies the documents so the number can be corrected.
    const dup = await call(STAFF, 'POST', `/api/faxes/${bad}/duplicate`, {});
    expect((await getFax(STAFF, dup.data.id)).documents.filter((d: Json) => d.kind === 'upload')).toHaveLength(1);
  });

  it('marks a fax Unknown when the carrier never reports, and needs confirmation before resending', async () => {
    const id = await draftAndSend(STAFF, '4165550005', 1);
    await run();
    expect((await getFax(STAFF, id)).fax.status).toBe('Sending');
    await run(later(35));
    expect((await getFax(STAFF, id)).fax.status).toBe('Sending');   // carrier still says sending
    await run(later(65));
    expect((await getFax(STAFF, id)).fax).toMatchObject({ status: 'Unknown', failureCategory: 'unknown' });
    expect((await call(STAFF, 'POST', `/api/faxes/${id}/retry`, {})).status).toBe(409);
    expect((await call(OTHER, 'POST', `/api/faxes/${id}/retry`, { confirmUnknown: true })).status).toBe(404);
    expect((await call(STAFF, 'POST', `/api/faxes/${id}/retry`, { confirmUnknown: true })).status).toBe(200);
    expect((await getFax(STAFF, id)).attempts).toHaveLength(2);
  });
});

describe('Receiving', () => {
  it('records an incoming fax, alerts intake, and lets intake assign it with a task', async () => {
    outbox.length = 0;
    const r = await call(OWNER, 'POST', '/api/fax/simulate/incoming', undefined, { bytes: await pdf(4), name: 'in.pdf' });
    expect(r.status).toBe(200);
    const inbox = (await call(INTAKE, 'GET', '/api/faxes?box=inbox&filter=unassigned')).data.faxes as Json[];
    expect(inbox).toHaveLength(1);
    const id = inbox[0].id;
    expect(inbox[0]).toMatchObject({ status: 'Received', pages: 4, readAt: null });
    expect(outbox.some(m => m.subject === 'Incoming Fax Received | 4 Pages | 416-555-0199' && m.to === 'fx-ivy@example.test')).toBe(true);
    expect((await call(STAFF, 'GET', `/api/faxes/${id}`)).status).toBe(404);
    expect(((await call(INTAKE, 'GET', '/api/attention')).data.alerts as Json[]).some(a => a.kind === 'Unassigned fax')).toBe(true);

    const f = await getFax(INTAKE, id);
    expect(f.fax.readAt).toBeTruthy();                               // opened, but not processed
    expect(f.fax.processedAt).toBeNull();
    expect((await call(STAFF, 'POST', `/api/faxes/${id}/assign`, { assignedId: ids[STAFF], rev: f.fax.rev })).status).toBe(404);
    expect((await call(INTAKE, 'POST', `/api/faxes/${id}/assign`, { assignedId: ids[STAFF], note: 'Please review', createTask: true, rev: f.fax.rev })).status).toBe(200);
    expect(outbox.some(m => /Fax Assigned to You/.test(m.subject) && m.to === 'fx-sam@example.test')).toBe(true);
    const tasks = (await call(STAFF, 'GET', `/api/trackers/${ids[STAFF]}`)).data.tasks as Json[];
    expect(tasks.some(t => t.title === `Review incoming fax ${String(f.fax.refNo).padStart(6, '0')}`)).toBe(true);
    expect(((await call(STAFF, 'GET', '/api/attention')).data.alerts as Json[]).some(a => a.kind === 'Fax assigned to you')).toBe(true);
    expect((await call(STAFF, 'POST', `/api/faxes/${id}/processed`, { processed: true })).status).toBe(200);
    expect(((await call(STAFF, 'GET', '/api/attention')).data.alerts as Json[]).some(a => a.kind === 'Fax assigned to you')).toBe(false);
    expect((await call(STAFF, 'GET', `/api/faxes/${id}/pdf`)).data.type).toBe('application/pdf');
    // Filing by hand when Box isn't connected.
    expect((await call(STAFF, 'POST', `/api/faxes/${id}/file`, {})).data.error).toMatch(/Box filing isn’t connected/);
    expect((await call(STAFF, 'POST', `/api/faxes/${id}/file`, { boxLink: 'https://app.box.com/file/123' })).status).toBe(200);
    expect((await getFax(STAFF, id)).fax.boxStatus).toBe('Filed');
  });
});

describe('Carrier webhooks and document links', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('base64');
  const tEnv = { ...env, FAX_PROVIDER: 'telnyx', TELNYX_PUBLIC_KEY: pub, TELNYX_API_KEY: 'test', TELNYX_CONNECTION_ID: 'test' };
  const hook = (raw: string, ts = Math.floor(Date.now() / 1000), key = privateKey) =>
    app.request('/hooks/fax/telnyx', { method: 'POST', headers: { 'content-type': 'application/json', 'telnyx-timestamp': String(ts), 'telnyx-signature-ed25519': sign(null, Buffer.from(`${ts}|${raw}`), key).toString('base64') }, body: raw }, tEnv);
  const event = JSON.stringify({ data: { record_type: 'event', id: 'evt-test-1', event_type: 'fax.sending.started', occurred_at: new Date().toISOString(), payload: { fax_id: 'unknown-fax', direction: 'outbound', status: 'sending' } } });

  it('accepts only correctly signed, recent events, and stores each event once', async () => {
    expect((await hook(event, Math.floor(Date.now() / 1000), generateKeyPairSync('ed25519').privateKey)).status).toBe(401);
    expect((await hook(event, Math.floor(Date.now() / 1000) - 3600)).status).toBe(401);
    expect((await app.request('/hooks/fax/telnyx', { method: 'POST', body: event }, tEnv)).status).toBe(401);
    expect((await hook(event)).status).toBe(200);
    expect((await hook(event)).status).toBe(200);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM fax_events WHERE event_id = 'evt-test-1'").first<number>('n');
    expect(n).toBe(1);
  });

  it('serves the outgoing PDF only through an unexpired signed link', async () => {
    const doc = await env.DB.prepare("SELECT id FROM fax_documents WHERE kind = 'final' LIMIT 1").first<string>('id');
    const url = new URL(signedMediaUrl(env, doc!));
    expect((await app.request(url.pathname + url.search, {}, env)).status).toBe(200);
    expect((await app.request(url.pathname + url.search.replace(/sig=./, 'sig=x'), {}, env)).status).toBe(403);
    const old = new URL(signedMediaUrl(env, doc!, Date.now() - 3 * 3600_000));
    expect((await app.request(old.pathname + old.search, {}, env)).status).toBe(403);
  });
});

describe('Audit, reports and settings', () => {
  it('keeps a tamper-evident audit trail that cannot be edited', async () => {
    const a = (await call(OWNER, 'GET', '/api/fax/audit')).data;
    expect(a.chain).toMatchObject({ ok: true, brokenAt: null });
    expect(a.chain.entries).toBeGreaterThan(10);
    expect(() => env.DB.raw.exec("UPDATE fax_audit_logs SET detail = 'x'")).toThrow(/cannot be changed/);
    expect(() => env.DB.raw.exec('DELETE FROM fax_audit_logs')).toThrow(/cannot be deleted/);
  });

  it('reports volumes by employee and exports CSV for management only', async () => {
    const r = (await call(OWNER, 'GET', '/api/fax/reports')).data;
    expect(r.totals.received).toBe(1);
    expect(r.totals.delivered).toBeGreaterThanOrEqual(1);
    expect(r.totals.retries).toBeGreaterThanOrEqual(2);
    expect((r.people as Json[]).find(p => p.name === 'Sam Sample')?.sent).toBeGreaterThanOrEqual(5);
    const csv = await call(OWNER, 'GET', '/api/fax/reports.csv');
    expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(csv.data.bytes)).toMatch(/^﻿Reference,Direction,Status/);
    expect((await call(STAFF, 'GET', '/api/fax/reports.csv')).status).toBe(403);
  });

  it('sends the daily report once, the morning after', async () => {
    outbox.length = 0;
    const tomorrow8 = new Date(Date.now() + 24 * 3600_000);
    tomorrow8.setUTCHours(13, 0, 0, 0);    // 8 or 9 a.m. in Toronto
    await run(tomorrow8);
    await run(tomorrow8);
    expect(outbox.filter(m => /Fax Centre Daily Report/.test(m.subject))).toHaveLength(1);
  });

  it('validates settings and protects them from stale saves', async () => {
    const s = (await call(OWNER, 'GET', '/api/fax/settings')).data.settings;
    expect((await call(OWNER, 'PUT', '/api/fax/settings', { ...s, faxNumber: '12345' })).status).toBe(400);
    expect((await call(OWNER, 'PUT', '/api/fax/settings', { ...s, rev: s.rev - 1 })).status).toBe(409);
    const cover = await call(OWNER, 'GET', '/api/fax/settings/sample-cover');
    expect((await PDFDocument.load(cover.data.bytes)).getPageCount()).toBe(1);
  });
});

describe('Documents, scheduling and virus scanning', () => {
  const torontoLocal = (d: Date) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map(x => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  };
  async function draft(user = STAFF, to = '4165550101') {
    return (await call(user, 'POST', '/api/faxes', { toNumber: to, organization: 'Sample Clinic', subject: 'Records' })).data.id as string;
  }
  async function send(id: string, extra: Json = {}) {
    const check = (await call(STAFF, 'GET', `/api/faxes/${id}/check`)).data;
    const rev = (await getFax(STAFF, id)).fax.rev;
    return call(STAFF, 'POST', `/api/faxes/${id}/send`, { rev, confirm: { toNumber: check.toNumber, pages: check.pages, matterId: check.matterId }, ...extra });
  }

  it('converts a TIFF into a fax page', async () => {
    const UTIF = (await import('utif')).default as unknown as { encodeImage(rgba: Uint8Array, w: number, h: number): ArrayBuffer };
    const w = 170, h = 220, rgba = new Uint8Array(w * h * 4).fill(255);
    for (let i = 0; i < w * 40 * 4; i += 4) { rgba[i] = 0; rgba[i + 1] = 0; rgba[i + 2] = 0; }
    const id = await draft();
    const up = await call(STAFF, 'POST', `/api/faxes/${id}/documents`, undefined, { bytes: new Uint8Array(UTIF.encodeImage(rgba, w, h)), name: 'scan.tif' });
    expect(up.status).toBe(201);
    expect(up.data.pages).toBe(1);
    expect((await getFax(STAFF, id)).documents[0]).toMatchObject({ sourceType: 'tiff', pages: 1 });
  });

  it('lets the sender choose, order and rotate pages, and sends exactly that', async () => {
    const id = await draft();
    const doc = (await call(STAFF, 'POST', `/api/faxes/${id}/documents`, undefined, { bytes: await pdf(3), name: 'three.pdf' })).data.id;
    const path = `/api/faxes/${id}/documents/${doc}/pages`;
    expect((await call(STAFF, 'POST', path, { ops: [] })).status).toBe(400);
    expect((await call(STAFF, 'POST', path, { ops: [{ p: 3, r: 0 }] })).status).toBe(400);
    expect((await call(OTHER, 'POST', path, { ops: [{ p: 0, r: 0 }] })).status).toBe(404);
    expect((await call(STAFF, 'POST', path, { ops: [{ p: 2, r: 90 }, { p: 0, r: 0 }] })).status).toBe(200);
    expect((await call(STAFF, 'GET', `/api/faxes/${id}/check`)).data.pages).toBe(3);   // cover + 2 kept pages
    expect((await send(id)).status).toBe(200);
    const sent = await PDFDocument.load((await call(STAFF, 'GET', `/api/faxes/${id}/pdf`)).data.bytes);
    expect(sent.getPageCount()).toBe(3);
    expect(sent.getPage(1).getRotation().angle).toBe(90);
    expect(sent.getPage(2).getRotation().angle).toBe(0);
  });

  it('holds a scheduled fax until its time, and can take it back to a draft before then', async () => {
    const id = await draft();
    await call(STAFF, 'POST', `/api/faxes/${id}/documents`, undefined, { bytes: await pdf(1), name: 'a.pdf' });
    expect((await send(id, { scheduleAt: torontoLocal(new Date(Date.now() - 3600_000)) })).status).toBe(400);
    expect((await send(id, { scheduleAt: torontoLocal(new Date(Date.now() + 40 * 86400_000)) })).status).toBe(400);
    const r = await send(id, { scheduleAt: torontoLocal(new Date(Date.now() + 60 * 60_000)) });
    expect(r.status).toBe(200);
    expect(r.data.scheduledAt).toBeTruthy();
    await run();
    expect((await getFax(STAFF, id)).fax).toMatchObject({ status: 'Queued', attempts: 0 });
    expect(((await call(STAFF, 'GET', '/api/faxes?box=outbox')).data.faxes as Json[]).find(f => f.id === id)?.scheduledAt).toBeTruthy();
    await run(later(61));
    expect((await getFax(STAFF, id)).fax.status).toBe('Delivered');

    const back = await draft();
    await call(STAFF, 'POST', `/api/faxes/${back}/documents`, undefined, { bytes: await pdf(1), name: 'b.pdf' });
    expect((await send(back, { scheduleAt: torontoLocal(new Date(Date.now() + 120 * 60_000)) })).status).toBe(200);
    expect((await call(OTHER, 'POST', `/api/faxes/${back}/unschedule`, {})).status).toBe(404);
    expect((await call(STAFF, 'POST', `/api/faxes/${back}/unschedule`, {})).status).toBe(200);
    const d = await getFax(STAFF, back);
    expect(d.fax.status).toBe('Draft');
    expect(d.documents.map((x: Json) => x.kind)).toEqual(['upload']);
  });

  it('scans uploads and received faxes when a scanner is configured', async () => {
    const { createServer } = await import('node:net');
    let infected = false;
    const server = createServer(sock => {
      sock.on('data', () => undefined);
      sock.on('end', () => sock.end(infected ? 'stream: Eicar-Test-Signature FOUND\0' : 'stream: OK\0'));
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const port = String((server.address() as { port: number }).port);
    const scanned = { ...env, CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: port };
    const upload = (id: string, e: Json, bytes: Uint8Array) => app.request(`/api/faxes/${id}/documents`, {
      method: 'POST', headers: { 'x-dev-user': STAFF, origin: 'http://localhost', 'content-type': 'application/octet-stream', 'x-file-name': 'a.pdf' }, body: bytes }, e as typeof env);
    try {
      const id = await draft();
      expect((await upload(id, scanned, await pdf(1))).status).toBe(201);
      expect((await getFax(STAFF, id)).documents[0].scanStatus).toBe('Clean');
      infected = true;
      const bad = await upload(id, scanned, await pdf(1));
      expect(bad.status).toBe(415);
      expect(((await bad.json()) as Json).error).toMatch(/found a threat/);
      expect((await getFax(STAFF, id)).documents).toHaveLength(1);
      // Scanner switched on but unreachable: the file is refused rather than let through.
      expect((await upload(id, { ...env, CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: '1' }, await pdf(1))).status).toBe(400);

      // A received fax the scanner flags is kept, but can't be opened.
      const before = (await call(INTAKE, 'GET', '/api/faxes?box=inbox')).data.faxes.length;
      const sim = await app.request('/api/fax/simulate/incoming', { method: 'POST', headers: { 'x-dev-user': OWNER, origin: 'http://localhost', 'content-type': 'application/octet-stream' }, body: await pdf(2) }, scanned);
      expect(sim.status).toBe(200);
      const inbox = (await call(INTAKE, 'GET', '/api/faxes?box=inbox')).data.faxes as Json[];
      expect(inbox).toHaveLength(before + 1);
      const flagged = await getFax(INTAKE, inbox[0].id);
      expect(flagged.fax.notes).toMatch(/virus scanner flagged/);
      expect((await call(INTAKE, 'GET', `/api/faxes/${inbox[0].id}/pdf`)).status).toBe(403);
      expect(flagged.log.some((l: Json) => l.action === 'Virus found')).toBe(true);
    } finally {
      server.close();
    }
  });
});
