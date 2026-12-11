import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { env } from './env';

// Properties › Accounts payable. Made-up people, places and amounts only.
const OWNER = 'owner@example.test';
const STAFF = 'ap-staff@example.test';
const OTHER = 'ap-no-props@example.test';
type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown, raw?: { bytes: Uint8Array; name: string }) {
  const headers: Record<string, string> = { 'x-dev-user': user, origin: 'http://localhost', 'content-type': raw ? 'application/octet-stream' : 'application/json' };
  if (raw) headers['x-file-name'] = raw.name;
  const res = await app.request(path, { method, headers, body: raw ? raw.bytes : body === undefined ? undefined : JSON.stringify(body) }, env);
  const data = (res.headers.get('content-type') || '').includes('json') ? ((await res.json()) as Json) : ({ type: res.headers.get('content-type') } as Json);
  return { status: res.status, data };
}
const get = (u: string, p: string) => call(u, 'GET', p);
const post = (u: string, p: string, b: unknown = {}) => call(u, 'POST', p, b);
const patch = (u: string, p: string, b: unknown) => call(u, 'PATCH', p, b);

let propertyId = '', plumber = '', otherDivision = '';
const bill = (over: Json = {}) => ({
  contactId: plumber, description: 'Replaced the hot water tank', serviceDate: '2026-11-20', propertyId, invoiceDate: '2026-11-22',
  amountCents: 100000, hstCents: 13000, depositCents: 20000, payMethod: 'E-transfer', etransferEmail: 'pay@sample-plumbing.example', comments: 'Call before paying', ...over,
});
const list = async () => (await get(STAFF, '/api/payables')).data.payables as Json[];

beforeAll(async () => {
  await get(OWNER, '/api/me');
  expect((await post(OWNER, '/api/members', { name: 'AP Staff', email: STAFF, role: 'Member', divisions: ['properties'] })).status).toBe(201);
  expect((await post(OWNER, '/api/members', { name: 'No Props', email: OTHER, role: 'Administrator', divisions: ['marketing'] })).status).toBe(201);
  propertyId = (await post(OWNER, '/api/properties', { name: 'Sample Lane triplex', address: '5 Sample Lane, Toronto ON' })).data.id;
  plumber = (await post(STAFF, '/api/contacts', { division: 'properties', name: 'Sam Sample', organization: 'Sample Plumbing Ltd.', role: 'Plumber', email: 'sam@sample-plumbing.example', phone: '416-555-0199', city: 'Toronto', status: 'Active', propertyIds: [propertyId] })).data.id;
  otherDivision = (await post(OWNER, '/api/contacts', { division: 'marketing', name: 'Not A Vendor', status: 'Active' })).data.id;
});

describe('Accounts payable', () => {
  it('is for the Properties division only', async () => {
    expect((await get(OTHER, '/api/payables')).status).toBe(403);
    expect((await post(OTHER, '/api/payables', bill())).status).toBe(403);
  });

  it('numbers bills, works out the total and amount due, and shows the provider’s contact details', async () => {
    const r = await post(STAFF, '/api/payables', bill());
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const r2 = await post(STAFF, '/api/payables', bill({ description: 'Snow clearing', amountCents: 50000, noHst: true, hstCents: 6500, depositCents: null, payMethod: 'Cash', etransferEmail: '' }));
    expect(r2.data.no).toBe(r.data.no + 1);
    const b = (await list()).find(x => x.id === r.data.id)!;
    expect(b).toMatchObject({ providerName: 'Sam Sample', providerCompany: 'Sample Plumbing Ltd.', contactPhone: '416-555-0199', contactEmail: 'sam@sample-plumbing.example',
      propertyName: 'Sample Lane triplex', totalCents: 113000, depositCents: 20000, enteredByName: 'AP Staff', status: 'Unpaid', comments: 'Call before paying' });
    const b2 = (await list()).find(x => x.id === r2.data.id)!;
    expect(b2).toMatchObject({ noHst: true, hstCents: 0, totalCents: 50000, payMethod: 'Cash' });
  });

  it('keeps only the payment details for the chosen method, checks them, and remembers them for the vendor', async () => {
    expect((await post(STAFF, '/api/payables', bill({ etransferEmail: '' }))).status).toBe(400);
    expect((await post(STAFF, '/api/payables', bill({ payMethod: 'Credit card' }))).status).toBe(400); // how to pay by card is required
    expect((await post(STAFF, '/api/payables', bill({ payMethod: 'EFT/Wire', etransferEmail: '' }))).status).toBe(400); // bank details yes/no is required
    expect((await post(STAFF, '/api/payables', bill({ contactId: otherDivision }))).status).toBe(400);
    expect((await post(STAFF, '/api/payables', bill({ depositCents: 999999 }))).status).toBe(400);
    const r = await post(STAFF, '/api/payables', bill({ payMethod: 'Credit card', cardHow: 'They send a payment link', cardFeePct: 2.4 }));
    expect(r.status).toBe(201);
    const b = (await list()).find(x => x.id === r.data.id)!;
    expect(b).toMatchObject({ payMethod: 'Credit card', cardHow: 'They send a payment link', cardFeePct: 2.4, etransferEmail: '' });
    const v = (await get(STAFF, `/api/payables/vendor/${plumber}`)).data;
    expect(v.contact).toMatchObject({ phone: '416-555-0199', organization: 'Sample Plumbing Ltd.' });
    expect(v.payment).toMatchObject({ payMethod: 'Credit card', cardHow: 'They send a payment link', cardFeePct: 2.4 });
    expect(v.propertyIds).toEqual([propertyId]);
  });

  it('marks bills paid (with the date) and keeps invoice uploads to PDFs and photos', async () => {
    const r = await post(STAFF, '/api/payables', bill());
    const b = (await list()).find(x => x.id === r.data.id)!;
    expect((await patch(STAFF, `/api/payables/${b.id}`, { ...bill(), status: 'Paid', rev: b.rev })).status).toBe(400); // paid date required
    expect((await patch(STAFF, `/api/payables/${b.id}`, { ...bill(), status: 'Paid', paidDate: '2026-12-01', rev: b.rev })).status).toBe(200);
    expect((await list()).find(x => x.id === b.id)).toMatchObject({ status: 'Paid', paidDate: '2026-12-01' });

    const pdf = new TextEncoder().encode('%PDF-1.4 sample invoice');
    expect((await call(STAFF, 'POST', `/api/payables/${b.id}/files`, undefined, { bytes: new TextEncoder().encode('not a pdf'), name: 'x.txt' })).status).toBe(415);
    const up = await call(STAFF, 'POST', `/api/payables/${b.id}/files`, undefined, { bytes: pdf, name: 'invoice-123.pdf' });
    expect(up.status).toBe(201);
    expect((await list()).find(x => x.id === b.id)!.files.map((f: Json) => f.fileName)).toEqual(['invoice-123.pdf']);
    expect((await get(STAFF, `/api/payables/${b.id}/files/${up.data.id}`)).data.type).toBe('application/pdf');
    expect((await get(OTHER, `/api/payables/${b.id}/files/${up.data.id}`)).status).toBe(403);
    expect((await post(STAFF, `/api/payables/${b.id}/files/${up.data.id}/remove`)).status).toBe(200);
  });
});
