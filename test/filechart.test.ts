import { deflateRawSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { excelDate, readXlsx } from '../src/worker/xlsx';
import { env } from './env';

// Made-up people and files only.
const OWNER = 'owner@example.test';
const STAFF = 'fc-sam@example.test';
const MEMBER = 'fc-mo@example.test';
const OUTSIDER = 'fc-nofirm@example.test';
const CLERK = 'fc-lee@example.test';
type Json = Record<string, any>;
const ids: Record<string, string> = {};

async function call(user: string, method: string, path: string, body?: unknown, raw?: Uint8Array) {
  const headers: Record<string, string> = { 'x-dev-user': user, origin: 'http://localhost' };
  let payload: Uint8Array | string | undefined;
  if (raw) { headers['content-type'] = 'application/octet-stream'; headers['x-file-name'] = 'chart.xlsx'; payload = raw; }
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await app.request(path, { method, headers, body: payload }, env);
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: (type.includes('json') ? await res.json() : { text: await res.text() }) as Json };
}

/** A minimal .xlsx: a zip of workbook XML with inline-string cells (deflated, as Excel writes them). */
function makeXlsx(sheets: Record<string, (string | number)[][]>) {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const col = (i: number) => (i >= 26 ? String.fromCharCode(64 + Math.floor(i / 26)) : '') + String.fromCharCode(65 + (i % 26));
  const names = Object.keys(sheets);
  const files: Record<string, string> = {
    'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
  };
  names.forEach((n, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheets[n].map((row, r) =>
      `<row r="${r + 1}">${row.map((v, c) => (v === '' ? '' : typeof v === 'number' ? `<c r="${col(c)}${r + 1}"><v>${v}</v></c>` : `<c r="${col(c)}${r + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`)).join('')}</row>`).join('')}</sheetData></worksheet>`;
  });
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(text)), nm = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(Buffer.byteLength(text), 22); local.writeUInt16LE(nm.length, 26);
    const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(Buffer.byteLength(text), 24); cd.writeUInt16LE(nm.length, 28); cd.writeUInt32LE(offset, 42);
    parts.push(local, nm, data); central.push(cd, nm); offset += 30 + nm.length + data.length;
  }
  const cdLen = central.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(cdLen, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...parts, ...central, end]));
}

const HEAD = ['No.', 'Client / matter', 'Referral', 'File type', 'Jurisdiction', 'File no.', 'Date of loss', 'DAS', 'Claim issued / served', 'Defence received', 'Discovery', 'Mediation', 'TR / pretrial', 'Status', 'Next action / comments', 'Owner', 'Next deadline', 'Receiving firm / payer', 'Currency', 'Legal fees billed', 'HST / GST billed', 'Payments against fees + tax', 'Outstanding fees + tax', 'Fee entitlement / terms', 'Verification', 'Source / Box', 'Email / secondary source'];
const line = (o: Partial<Record<string, string | number>>) => HEAD.map(h => o[h] ?? '');
const workbook = () => makeXlsx({
  Overview: [['Sample | Master File Chart'], ['Section', 'Rows']],
  Active: [HEAD,
    line({ 'No.': 1, 'Client / matter': 'Sample, Ada', Referral: 'JD', 'File type': 'PI — slip & fall', Jurisdiction: 'Ontario', 'File no.': 'T9001', 'Date of loss': '2024-12-01', 'Claim issued / served': 'Issued Jan 16, 2025', Status: 'Active', 'Next action / comments': 'Set down for trial.', Owner: 'Sam', 'Next deadline': 46000, Currency: 'CAD', 'Legal fees billed': '1,000.00', 'HST / GST billed': '130', 'Payments against fees + tax': '500', 'Source / Box': 'https://account.box.com/folder/1' }),
    // Same file number, a second workstream: kept as its own row.
    line({ 'Client / matter': 'Sample, Ada', 'File type': 'Accident benefits', 'File no.': 'T9001' }),
    line({ 'No.': 2, 'Client / matter': 'Example, Ben', 'File no.': 'T9002', 'Date of loss': 'Sept 2022 onward', Owner: 'Nobody Here', 'Legal fees billed': 'TBD', 'Source / Box': 'see binder' }),
  ],
  'Settled - Closed': [HEAD, line({ 'Client / matter': 'Closed, Cy', 'File no.': 'T9003', Currency: 'USD', 'Legal fees billed': '200' })],
  Transferred: [HEAD, line({ 'Client / matter': 'Moved, Di', 'Receiving firm / payer': 'Sample Law' })],
  'Verify - Intake': [HEAD, line({ 'Client / matter': 'Intake, Eve', Status: 'PNC — consultation' }), line({ 'Client / matter': 'Intake, Eve' })],
});

beforeAll(async () => {
  ids[OWNER] = (await call(OWNER, 'GET', '/api/me')).data.member.id;
  // Sam and Mo are lawyers (only lawyers own files); Nia is neither a lawyer nor in JD Law; Lee is in JD Law but not a lawyer.
  for (const [email, name, role, divisions, lawyer] of [[STAFF, 'Sam Sample', 'Administrator', ['jdco'], true], [MEMBER, 'Mo Sample', 'Member', ['jdco'], true], [OUTSIDER, 'Nia Sample', 'Member', [], false], [CLERK, 'Lee Sample', 'Member', ['jdco'], false]] as const) {
    const r = await call(OWNER, 'POST', '/api/members', { name, email, role, divisions, lawyer });
    expect(r.status).toBe(201);
    ids[email] = r.data.id;
  }
});

describe('Excel reader', () => {
  it('reads sheets, inline and numeric cells, and Excel date numbers', () => {
    const book = readXlsx(makeXlsx({ One: [['a', 'b & c'], ['', 3]] }));
    expect(book.get('One')).toEqual([['a', 'b & c'], ['', '3']]);
    expect(excelDate('45658')).toBe('2025-01-01');
    expect(excelDate('Sept 2022')).toBe('Sept 2022');
    expect(() => readXlsx(new TextEncoder().encode('not a workbook'))).toThrow();
  });
});

describe('File chart', () => {
  it('is for JD Law staff only, and import is for administrators', async () => {
    expect((await call(OUTSIDER, 'GET', '/api/file-chart')).status).toBe(403);
    expect((await call(MEMBER, 'GET', '/api/file-chart')).status).toBe(200);
    expect((await call(MEMBER, 'POST', '/api/file-chart/import', undefined, workbook())).status).toBe(403);
    expect((await call(MEMBER, 'GET', '/api/file-chart/export')).status).toBe(403);
  });

  it('previews then imports the Excel chart, skipping repeats and keeping anything it can’t place', async () => {
    const pre = await call(STAFF, 'POST', '/api/file-chart/import', undefined, workbook());
    expect(pre.status).toBe(200);
    expect(pre.data).toMatchObject({ committed: false, newCount: 6, bySection: { active: 3, closed: 1, transferred: 1, intake: 1 }, ignoredSheets: ['Overview'] });
    expect(pre.data.duplicates).toEqual([{ sheet: 'Verify - Intake', line: 3, name: 'Intake, Eve' }]);
    expect(pre.data.notes[0].message).toMatch(/Owner “Nobody Here”.*Legal fees billed.*Source \/ Box/);
    expect((await call(STAFF, 'GET', '/api/file-chart?section=all')).data.rows).toHaveLength(0);

    const done = await call(STAFF, 'POST', '/api/file-chart/import?commit=1', undefined, workbook());
    expect(done.data).toMatchObject({ committed: true, newCount: 6 });
    const list = (await call(MEMBER, 'GET', '/api/file-chart')).data;
    expect(list.counts).toEqual({ active: 3, closed: 1, transferred: 1, intake: 1 });
    expect(list.owing).toEqual({ CAD: 63000, USD: 20000 });
    const ada = list.rows.find((r: Json) => r.fileNumber === 'T9001' && r.fileType !== 'Accident benefits');
    expect(ada).toMatchObject({ clientMatter: 'Sample, Ada', fileType: 'PI — slip & fall', ownerId: ids[STAFF], ownerName: 'Sam Sample', nextDeadline: '2025-12-09', feesCents: 100000, taxCents: 13000, paymentsCents: 50000, outstandingCents: 63000, boxLink: 'https://account.box.com/folder/1', verification: 'Review' });
    const ben = list.rows.find((r: Json) => r.fileNumber === 'T9002');
    expect(ben).toMatchObject({ lossDate: 'Sept 2022 onward', ownerId: null, feesCents: null, boxLink: '' });
    expect(ben.feeTerms).toBe('Owner: Nobody Here; Legal fees billed: TBD; Source / Box: see binder');

    // Importing the same workbook again adds nothing.
    expect((await call(STAFF, 'POST', '/api/file-chart/import?commit=1', undefined, workbook())).data.newCount).toBe(0);
    expect((await call(STAFF, 'POST', '/api/file-chart/import', undefined, new TextEncoder().encode('nope'))).status).toBe(400);
  });

  it('adds, edits with a revision check, moves between sections, and exports', async () => {
    const base = { section: 'intake', clientMatter: 'New, Fay', fileType: 'MVA', ownerId: ids[MEMBER], nextDeadline: '2026-01-15', feesCents: 10000, taxCents: 1300, paymentsCents: null };
    expect((await call(MEMBER, 'POST', '/api/file-chart', { ...base, ownerId: ids[OUTSIDER] })).status).toBe(400);
    const notLawyer = await call(MEMBER, 'POST', '/api/file-chart', { ...base, ownerId: ids[CLERK] });
    expect([notLawyer.status, notLawyer.data.error]).toEqual([400, 'Choose a lawyer as the file owner.']);
    // Only Jasmine marks someone as a lawyer; Jasmine (the Owner) can own files.
    expect((await call(STAFF, 'POST', '/api/members', { name: 'Zed Sample', email: 'fc-zed@example.test', role: 'Member', divisions: [], lawyer: true })).status).toBe(403);
    expect((await call(MEMBER, 'POST', '/api/file-chart', { ...base, clientMatter: 'ZZTEST Owner file', ownerId: ids[OWNER] })).status).toBe(201);
    expect((await call(MEMBER, 'POST', '/api/file-chart', { ...base, boxLink: 'http://insecure.example' })).status).toBe(400);
    const id = (await call(MEMBER, 'POST', '/api/file-chart', base)).data.id;
    let row = (await call(MEMBER, 'GET', '/api/file-chart?section=intake')).data.rows.find((r: Json) => r.id === id);
    expect(row.outstandingCents).toBe(11300);

    expect((await call(MEMBER, 'PATCH', `/api/file-chart/${id}`, { ...base, section: 'active', fileNumber: 'T9010', rev: row.rev })).status).toBe(200);
    expect((await call(MEMBER, 'PATCH', `/api/file-chart/${id}`, { ...base, rev: row.rev })).status).toBe(409);
    row = (await call(MEMBER, 'GET', '/api/file-chart?section=active')).data.rows.find((r: Json) => r.id === id);
    expect(row).toMatchObject({ section: 'active', fileNumber: 'T9010' });

    // The owner sees an overdue deadline in their attention centre.
    const alerts = (await call(MEMBER, 'GET', '/api/attention')).data.alerts as Json[];
    expect(alerts.find(a => a.key.startsWith(`filechart:${id}`))).toMatchObject({ kind: 'File deadline passed', title: 'T9010 New, Fay', link: 'file-chart' });

    const csv = await call(STAFF, 'GET', '/api/file-chart/export');
    expect(csv.status).toBe(200);
    expect(csv.data.text).toContain('Section,Client / matter');
    expect(csv.data.text).toContain('Active,"New, Fay"');

    expect((await call(MEMBER, 'POST', `/api/file-chart/${id}/delete`, {})).status).toBe(403);
    expect((await call(STAFF, 'POST', `/api/file-chart/${id}/delete`, {})).status).toBe(403);
    expect((await call(OWNER, 'POST', `/api/file-chart/${id}/delete`, {})).status).toBe(200);
    expect((await call(STAFF, 'GET', '/api/file-chart?section=all')).data.rows.some((r: Json) => r.id === id)).toBe(false);
  });
});
