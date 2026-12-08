import { beforeAll, describe, expect, it } from 'vitest';
import { outbox } from '../src/worker/email/mail';
import { app } from '../src/worker/index';
import { runStudioScheduler } from '../src/worker/routes/studio';
import { env } from './env';

// Made-up people and files only.
const OWNER = 'owner@example.test';
const PROD = 'ps-cris@example.test';
const MKT = 'ps-mia@example.test';
const OUT = 'ps-out@example.test';
type Json = Record<string, any>;
const ids: Record<string, string> = {};

async function call(user: string, method: string, path: string, body?: unknown, raw?: { bytes: Uint8Array; name: string }) {
  const headers: Record<string, string> = { 'x-dev-user': user, origin: 'http://localhost' };
  let payload: Uint8Array | string | undefined;
  if (raw) { headers['content-type'] = 'application/octet-stream'; headers['x-file-name'] = encodeURIComponent(raw.name); payload = raw.bytes; }
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await app.request(path, { method, headers, body: payload }, env);
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: (type.includes('json') ? await res.json() : { text: await res.text() }) as Json };
}
const pdf = (label: string) => ({ bytes: new TextEncoder().encode(`%PDF-1.4 ${label}`), name: `${label}.pdf` });
const ws = async (id: string, user = OWNER) => (await call(user, 'GET', `/api/studio/editions/${id}`)).data;
const setStatus = async (user: string, id: string, status: string, extra: Json = {}) => call(user, 'POST', `/api/studio/editions/${id}/status`, { rev: (await ws(id)).edition.rev, status, ...extra });

beforeAll(async () => {
  ids[OWNER] = (await call(OWNER, 'GET', '/api/me')).data.member.id;
  for (const [email, name, divisions] of [[PROD, 'Cris Sample', ['publishing']], [MKT, 'Mia Sample', ['marketing']], [OUT, 'Oz Sample', []]] as const) {
    const r = await call(OWNER, 'POST', '/api/members', { name, email, role: 'Member', divisions });
    expect(r.status).toBe(201);
    ids[email] = r.data.id;
  }
});

describe('Publishing Studio', () => {
  it('renames the home owner handbooks, and shares a book cover across its editions', async () => {
    const eds: Json[] = (await call(OWNER, 'GET', '/api/studio/editions')).data.editions;
    const titles = new Set(eds.filter(e => e.bookCode?.startsWith('HOI-00')).map(e => e.title));
    expect(titles).toContain('The Property Owner’s Insurance Handbook');
    expect(titles).toContain('The Property Owner’s Insurance Handbook – Practitioner’s Guide');
    expect([...titles].some(t => t.includes('Home Owner’s'))).toBe(false);

    const [ca, us] = eds.filter(e => e.bookCode === 'HOI-003');
    expect(ca.coverFileId).toBeNull();
    const png = { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), name: 'cover.png' };
    const up = await call(PROD, 'POST', `/api/studio/editions/${ca.id}/files?category=cover&send=`, undefined, png);
    expect(up.status).toBe(201);
    expect((await ws(ca.id)).edition.coverFileId).toBe(up.data.id);
    expect((await ws(us.id)).edition.coverFileId).toBe(up.data.id);
  });

  it('loads the 21 seeded editions and reconciles to 4 published, 13 in development and 4 to confirm', async () => {
    const { data } = await call(OWNER, 'GET', '/api/studio/editions');
    const eds: Json[] = data.editions;
    expect(eds).toHaveLength(21);
    const count = (s: string) => eds.filter(e => e.status === s).length;
    expect([count('Published'), count('In development'), count('To confirm')]).toEqual([4, 13, 4]);
    expect(new Set(eds.map(e => e.versionId)).size).toBe(18);
    expect(new Set(eds.map(e => e.bookId)).size).toBe(15);
    expect(new Set(eds.map(e => e.seriesId)).size).toBe(4);
    expect(eds.filter(e => e.code.startsWith('HOI-')).map(e => e.code)).toContain('HOI-002-US-E01');
    const second = await ws('pe-jdk-001-e02');
    expect(second.edition.previousEditionId).toBe('pe-jdk-001-e01');
    expect(second.checklist.map((k: Json) => k.item)).toContain('Additional recipes incorporated');
  });

  it('keeps unpublished work to JD Publishing; marketing sees the library and calendar only', async () => {
    expect((await call(OUT, 'GET', '/api/studio/meta')).status).toBe(403);
    expect((await call(MKT, 'GET', '/api/studio/editions')).status).toBe(403);
    expect((await call(MKT, 'GET', '/api/studio/editions/pe-jdk-004-e01')).status).toBe(403);
    expect((await call(MKT, 'GET', '/api/studio/meta')).data.access).toBe('marketing');
    const lib = await call(MKT, 'GET', '/api/studio/library');
    expect(lib.data.editions.map((e: Json) => e.code).sort()).toEqual(['JDK-001-E01', 'JDK-002-E01', 'JDK-003-E01', 'LG-001-E01']);
    expect((await call(MKT, 'GET', '/api/studio/calendar')).status).toBe(200);
    expect((await call(PROD, 'PUT', '/api/studio/settings', { authorId: null, productionId: ids[PROD] })).status).toBe(403);
    expect((await call(OWNER, 'PUT', '/api/studio/settings', { authorId: null, productionId: ids[PROD], notifyFromEmail: '' })).status).toBe(200);
  });

  it('runs a review cycle: version-linked feedback, revision tasks, version-specific approval, and new files withdraw approval', async () => {
    const id = 'pe-jdk-004-e01';
    expect((await setStatus(OWNER, id, 'Formatting in Progress')).status).toBe(200);
    expect((await ws(id)).edition.ownerId).toBe(ids[PROD]);

    // Production uploads V01 and sends it for review: the author owns the next action.
    const v1 = await call(PROD, 'POST', `/api/studio/editions/${id}/files?category=working&send=review`, undefined, pdf('interior-v1'));
    expect(v1.status).toBe(201);
    expect(v1.data.revision).toBe(1);
    let w = await ws(id);
    expect([w.edition.status, w.edition.ownerId]).toEqual(['Awaiting Author Review', ids[OWNER]]);
    expect((await call(OWNER, 'GET', '/api/studio/notices')).data.notices.some((n: Json) => n.kind === 'New assignment' && n.title.startsWith('JDK-004-E01'))).toBe(true);

    // The author asks for revisions on V01 and mentions production.
    const fb = await call(OWNER, 'POST', `/api/studio/editions/${id}/feedback`, { body: 'Please revise the heading spacing in chapter 4, @Cris.', kind: 'revision', fileId: v1.data.id, dueDate: '2030-01-10' });
    expect(fb.status).toBe(201);
    w = await ws(id);
    expect([w.edition.status, w.edition.ownerId, w.edition.openTasks ?? null]).toEqual(['Revisions Requested', ids[PROD], null]);
    expect(w.feedback[0].fileRevision).toBe(1);
    const prodNotices = (await call(PROD, 'GET', '/api/studio/notices')).data.notices.map((n: Json) => n.kind);
    expect(prodNotices).toEqual(expect.arrayContaining(['Revision requested', 'Mentioned']));
    const row = (await call(OWNER, 'GET', '/api/studio/editions')).data.editions.find((e: Json) => e.id === id);
    expect([row.openTasks, row.authorFeedback]).toEqual([1, 'Please revise the heading spacing in chapter 4, @Cris.']);

    // Approval is blocked while the request is open, and is the author's to give.
    expect((await call(OWNER, 'POST', `/api/studio/editions/${id}/approve`, { fileId: v1.data.id })).status).toBe(400);
    expect((await call(PROD, 'POST', `/api/studio/editions/${id}/approve`, { fileId: v1.data.id })).status).toBe(403);

    // V02 keeps V01; resolving the request hands the edition back to the author.
    const v2 = await call(PROD, 'POST', `/api/studio/editions/${id}/files?category=working`, undefined, pdf('interior-v2'));
    expect(v2.data.revision).toBe(2);
    expect((await call(PROD, 'POST', `/api/studio/feedback/${fb.data.id}/resolve`, { resolution: 'Fixed in V02.' })).status).toBe(200);
    w = await ws(id);
    expect([w.edition.status, w.edition.ownerId]).toEqual(['Awaiting Author Review', ids[OWNER]]);

    // Only the current version can be approved; approval names the exact file and hands the edition to production.
    expect((await call(OWNER, 'POST', `/api/studio/editions/${id}/approve`, { fileId: v1.data.id })).data.error).toMatch(/current version \(V02\)/);
    expect((await call(OWNER, 'POST', `/api/studio/editions/${id}/approve`, { fileId: v2.data.id, note: 'Looks good.' })).status).toBe(200);
    w = await ws(id);
    expect([w.edition.status, w.edition.ownerId, w.edition.approvedFileId]).toEqual(['Approved for Publication', ids[PROD], v2.data.id]);
    expect(w.checklist.find((k: Json) => k.item === 'Final author approval').state).toBe('done');

    // A revised file withdraws the approval and goes back to the author.
    const v3 = await call(PROD, 'POST', `/api/studio/editions/${id}/files?category=working`, undefined, pdf('interior-v3'));
    w = await ws(id);
    expect([w.edition.status, w.edition.approvedFileId, w.files.length]).toEqual(['Awaiting Author Review', null, 3]);
    expect(w.approvals[0].revokedReason).toMatch(/V03 uploaded after approval/);
    expect(w.checklist.find((k: Json) => k.item === 'Final author approval').state).toBe('open');
    expect((await call(OWNER, 'POST', `/api/studio/editions/${id}/approve`, { fileId: v3.data.id })).status).toBe(200);
  });

  it('gates KDP submission and publication, with recorded exceptions for administrators', async () => {
    const id = 'pe-jdk-004-e01';
    const blocked = await setStatus(PROD, id, 'Submitted to KDP');
    expect(blocked.status).toBe(400);
    expect(blocked.data.error).toMatch(/checklist item/);
    expect((await setStatus(OWNER, id, 'Submitted to KDP', { reason: 'Proof reviewed offline.' })).status).toBe(200);
    expect((await ws(id)).activity.some((a: Json) => a.kind === 'Exception' && /Proof reviewed offline/.test(a.detail))).toBe(true);

    expect((await setStatus(OWNER, id, 'Published')).data.error).toMatch(/no publication format/);
    expect((await call(PROD, 'POST', `/api/studio/editions/${id}/formats`, { format: 'Kindle eBook', status: 'Live', asin: 'B0TEST1234', url: 'https://www.amazon.com/dp/B0TEST1234', priceCents: 999 })).status).toBe(201);
    expect((await setStatus(PROD, id, 'Published')).status).toBe(200);
    const w = await ws(id);
    expect(w.edition.status).toBe('Published');
    expect(w.edition.releaseDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect((await call(MKT, 'GET', '/api/studio/notices')).data.notices.some((n: Json) => n.kind === 'Published')).toBe(true);
    const lib = (await call(MKT, 'GET', '/api/studio/library')).data.editions.find((e: Json) => e.id === id);
    expect(lib.formats[0].url).toBe('https://www.amazon.com/dp/B0TEST1234');
    // Marketing still can't open manuscripts.
    expect((await call(MKT, 'GET', `/api/studio/files/${w.files[0].id}`)).status).toBe(403);
    expect((await call(PROD, 'GET', `/api/studio/files/${w.files[0].id}`)).status).toBe(200);
    expect((await setStatus(OWNER, id, 'Approved for Publication')).status).toBe(400);
  });

  it('creates a new edition without touching the old one, and keeps jurisdictional versions independent', async () => {
    const created = await call(PROD, 'POST', '/api/studio/versions/pv-jdk-004/editions', { status: 'Concept / Planned' });
    expect(created.status).toBe(201);
    const e2 = await ws(created.data.id);
    expect([e2.edition.code, e2.edition.number, e2.edition.previousEditionId, e2.edition.status, e2.edition.approvedFileId]).toEqual(['JDK-004-E02', 2, 'pe-jdk-004-e01', 'Concept / Planned', null]);
    expect(e2.files).toHaveLength(0);
    expect(e2.checklist.every((k: Json) => k.state === 'open')).toBe(true);
    const e1 = await ws('pe-jdk-004-e01');
    expect([e1.edition.status, e1.files.length, e1.feedback.length]).toEqual(['Published', 3, 1]);

    const us = await ws('pe-hoi-001-us-e01');
    expect((await call(PROD, 'PATCH', '/api/studio/editions/pe-hoi-001-us-e01', { ...us.edition, rev: us.edition.rev, dueDate: '2030-03-01', ownerId: null, legalReviewerId: null, updateRequired: false })).status).toBe(200);
    expect((await ws('pe-hoi-001-ca-e01')).edition.dueDate).toBe('');
    // A new province-level version is a new record with its own first edition.
    const on = await call(PROD, 'POST', '/api/studio/books/pb-hoi-001/versions', { country: 'CA', region: 'ON', status: 'In development' });
    expect(on.status).toBe(201);
    expect((await ws(on.data.editionId)).edition.code).toBe('HOI-001-CA-ON-E01');
    expect((await call(PROD, 'POST', '/api/studio/books/pb-hoi-001/versions', { country: 'CA', region: 'ON' })).status).toBe(409);
  });

  it('keeps edit history, an append-only activity log, and exports the tracker', async () => {
    const id = 'pe-lg-002-e01';
    const msg = await call(PROD, 'POST', `/api/studio/editions/${id}/feedback`, { body: 'Cover draft is ready.' });
    expect((await call(OWNER, 'PATCH', `/api/studio/feedback/${msg.data.id}`, { body: 'Changed.' })).status).toBe(403);
    expect((await call(PROD, 'PATCH', `/api/studio/feedback/${msg.data.id}`, { body: 'Cover draft 2 is ready.' })).status).toBe(200);
    expect((await call(PROD, 'GET', `/api/studio/feedback/${msg.data.id}/history`)).data.history[0].body).toBe('Cover draft is ready.');
    expect(() => env.DB.raw.exec("UPDATE pub_activity SET detail = 'x'")).toThrow(/append-only/);
    expect(() => env.DB.raw.exec('DELETE FROM pub_activity')).toThrow(/append-only/);
    const csv = await call(PROD, 'GET', '/api/studio/export');
    expect(csv.data.text).toMatch(/Edition ID/);
    expect(csv.data.text).toMatch(/LG-002-E01/);
  });

  it('sends deadline reminders and emails them without manuscript content', async () => {
    const id = 'pe-lg-003-e01';
    expect((await setStatus(OWNER, id, 'Manuscript Submitted')).status).toBe(200);
    const w = await ws(id);
    await call(PROD, 'PATCH', `/api/studio/editions/${id}`, { ...w.edition, rev: w.edition.rev, dueDate: '2020-01-01', legalReviewerId: null, updateRequired: false });
    await call(OWNER, 'POST', `/api/studio/editions/${id}/feedback`, { body: 'Secret plot twist in chapter 9.' });
    expect((await call(PROD, 'PUT', '/api/studio/prefs', { emailMode: 'instant', reminderDays: 3 })).status).toBe(200);
    outbox.length = 0;
    const r = await runStudioScheduler(env);
    expect(r.reminders).toBeGreaterThanOrEqual(1);
    expect((await runStudioScheduler(env)).reminders).toBe(0);
    expect((await call(PROD, 'GET', '/api/studio/notices')).data.notices.some((n: Json) => n.kind === 'Overdue' && n.title.startsWith('LG-003-E01'))).toBe(true);
    const mine = outbox.filter(m => m.to === PROD);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.some(m => /Overdue/.test(m.subject))).toBe(true);
    // Bodies are base64 in the MIME message: decode them before checking what they say.
    const bodies = mine.map(m => m.raw.split(/--[^\r\n]+/).map(part => Buffer.from((part.split(/\r?\n\r?\n/)[1] ?? '').replace(/\s/g, ''), 'base64').toString('utf8')).join('\n')).join('\n');
    expect(bodies).toMatch(/LG-003-E01/);
    expect(bodies).toMatch(/studio-book\/pe-lg-003-e01/);
    expect(bodies).not.toMatch(/plot twist/);
    const att = (await call(PROD, 'GET', '/api/attention')).data;
    expect(JSON.stringify(att)).toMatch(/LG-003-E01/);
  });

  it('takes feedback on a version with a link and a document, kept out of the workspace data', async () => {
    const id = 'pe-jdk-005-e01';
    const v1 = await call(PROD, 'POST', `/api/studio/editions/${id}/files?category=working`, undefined, pdf('jdk5-v1'));
    expect(v1.data.revision).toBe(1);
    expect((await call(OWNER, 'POST', `/api/studio/editions/${id}/feedback`, { body: 'See notes.', fileId: v1.data.id, link: 'http://not-secure.example' })).status).toBe(400);
    const fb = await call(OWNER, 'POST', `/api/studio/editions/${id}/feedback`, { body: 'Tighten the margins; marked-up pages attached.', kind: 'revision', fileId: v1.data.id, link: 'https://example.test/markup' });
    expect(fb.status).toBe(201);

    // Only the author of a message can attach its document.
    expect((await call(PROD, 'POST', `/api/studio/feedback/${fb.data.id}/attachment`, undefined, pdf('not-mine'))).status).toBe(403);
    expect((await call(OWNER, 'POST', `/api/studio/feedback/${fb.data.id}/attachment`, undefined, pdf('markup'))).status).toBe(201);

    const w = await ws(id, PROD);
    const msg = w.feedback.find((f: Json) => f.id === fb.data.id);
    expect(msg).toMatchObject({ fileId: v1.data.id, fileRevision: 1, link: 'https://example.test/markup', attachName: 'markup.pdf', kind: 'revision' });
    expect(msg.attachData).toBeUndefined();
    const doc = await call(PROD, 'GET', `/api/studio/feedback/${fb.data.id}/attachment`);
    expect(doc.status).toBe(200);
    expect(doc.data.text).toContain('%PDF-1.4 markup');
    expect((await call(MKT, 'GET', `/api/studio/feedback/${fb.data.id}/attachment`)).status).toBe(403);

    // Replies can carry a link too.
    const reply = await call(PROD, 'POST', `/api/studio/editions/${id}/feedback`, { body: 'Done in the next version.', parentId: fb.data.id, link: 'https://example.test/v2' });
    expect(reply.status).toBe(201);
    expect((await ws(id)).feedback.find((f: Json) => f.id === reply.data.id).link).toBe('https://example.test/v2');
  });
});
