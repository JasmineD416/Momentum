import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { readSubmission, toPnc } from '../src/worker/routes/webintake';
import { env } from './env';

// Made-up enquiries and people only.
const OWNER = 'owner@example.test';
const STAFF = 'wi-staff@example.test';
type Json = Record<string, any>;
let staffId = '';

async function call(user: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-dev-user': user, origin: 'http://localhost' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: (type.includes('json') ? await res.json() : { text: await res.text() }) as Json };
}
/** What Elementor's Webhook action sends: a server-to-server form post, with no cookie and no origin. */
async function post(path: string, form: Record<string, string>) {
  const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() }, env);
  return { status: res.status, data: (await res.json()) as Json };
}
const hookPath = (url: string) => new URL(url).pathname;
const pncs = async () => (await call(OWNER, 'GET', '/api/pncs?status=All')).data.pncs as Json[];

// Elementor simple mode: field labels as keys.
const simple = {
  'Full Name': 'Sam Sample', Email: 'sam@example.test', 'Phone (to promptly follow up your consultation)': '555-0100', Company: 'Sample Lending Co.',
  Location: 'Ontario', 'Type of matter': 'Cross-Border Private Lending Advisory', 'Brief overview (do not include confidential or privileged details)': 'Question about a sample loan.',
  'Where did you hear about us?': 'Law Girl Podcast', 'Privacy Policy': 'on', Date: 'December 6, 2026', 'Page URL': 'https://example.test/contact/', 'Remote IP': '203.0.113.9', form_id: 'abc', form_name: 'Contact Form',
};
// Elementor advanced mode: fields[id][value] with titles.
const advanced = {
  'form[id]': 'abc', 'form[name]': 'Contact Form',
  'fields[nameJD][id]': 'nameJD', 'fields[nameJD][title]': 'Full Name', 'fields[nameJD][value]': 'Alex Example',
  'fields[emailJD][value]': 'alex@example.test', 'fields[phoneNumberJD][value]': '555-0101',
  'fields[typeOfMatterJD][value]': 'Property Insurance Claims', 'fields[descJD][value]': 'Sample roof damage claim was denied.',
  'fields[field_0d76872][title]': 'Where did you hear about us?', 'fields[field_0d76872][value]': 'Google search',
  'meta[remote_ip][value]': '203.0.113.10',
};

beforeAll(async () => {
  await call(OWNER, 'GET', '/api/me');
  const r = await call(OWNER, 'POST', '/api/members', { name: 'Wen Sample', email: STAFF, role: 'Member', divisions: ['jdco'] });
  expect(r.status).toBe(201);
  staffId = r.data.id;
});

describe('Reading website form submissions', () => {
  it('maps the contact form fields onto a PNC', () => {
    const p = toPnc(readSubmission(new URLSearchParams(simple).toString(), 'application/x-www-form-urlencoded'));
    expect([p.name, p.email, p.phone, p.caseType]).toEqual(['Sam Sample', 'sam@example.test', '555-0100', 'Cross-border private lending']);
    expect(p.data).toMatchObject({ source: 'Podcast', referrer: 'Law Girl Podcast', contactMethod: 'Website form', jurisdiction: 'Ontario', lendingCompany: 'Sample Lending Co.', intakeStaffId: null });
    expect(p.data.summary).toContain('Question about a sample loan.');
    expect(p.data.summary).toContain('Type of matter: Cross-Border Private Lending Advisory');
    expect(p.data.summary).not.toContain('203.0.113.9');
    const a = toPnc(readSubmission(new URLSearchParams(advanced).toString(), ''));
    expect([a.name, a.email, a.caseType, a.data.source]).toEqual(['Alex Example', 'alex@example.test', 'Property insurance claim', 'Google']);
    const j = toPnc(readSubmission(JSON.stringify({ name: 'Jo Json', email: 'not an email', message: 'Hi' }), 'application/json'));
    expect([j.name, j.email, j.caseType, j.data.source]).toEqual(['Jo Json', '', 'Other', 'Website']);
    expect(j.data.summary).toContain('Email as entered: not an email');
  });
});

describe('Website form link', () => {
  let url = '', linkId = '';

  it('is created by administrators only, and shown in full once', async () => {
    expect((await call(STAFF, 'POST', '/api/web-intake/links', { name: 'Sample site form' })).status).toBe(403);
    expect((await call(STAFF, 'GET', '/api/web-intake/links')).status).toBe(403);
    const r = await call(OWNER, 'POST', '/api/web-intake/links', { name: 'Sample site form' });
    expect(r.status).toBe(201);
    url = r.data.url; linkId = r.data.id;
    expect(url).toMatch(/\/hooks\/web-intake\/[A-Za-z0-9_-]{40,}$/);
    const list = (await call(OWNER, 'GET', '/api/web-intake/links')).data.links;
    expect(JSON.stringify(list)).not.toContain(url.split('/').pop());
    const stored = (env.DB as any).raw.prepare('SELECT token_hash FROM intake_links WHERE id = ?').get(linkId) as { token_hash: string };
    expect(url).not.toContain(stored.token_hash);
  });

  it('adds each submission as a New PNC, once, and alerts JD Law until someone is assigned', async () => {
    expect((await post('/hooks/web-intake/not-a-real-token-but-long-enough-xx', simple)).status).toBe(404);
    expect((await post(hookPath(url), {})).data.ignored).toBe(true); // Elementor's test post
    expect((await post(hookPath(url), simple)).status).toBe(200);
    expect((await post(hookPath(url), simple)).data.duplicate).toBe(true);
    const p = (await pncs()).find(x => x.name === 'Sam Sample')!;
    expect(p).toMatchObject({ status: 'New', caseType: 'Cross-border private lending', webLinkId: linkId, webLinkName: 'Sample site form', intakeName: null, nextAction: 'Respond to website enquiry' });
    expect((await pncs()).filter(x => x.name === 'Sam Sample')).toHaveLength(1);
    expect((await call(OWNER, 'GET', '/api/web-intake/links')).data.links[0].uses).toBe(1);

    const alerts = JSON.stringify((await call(STAFF, 'GET', '/api/attention')).data);
    expect(alerts).toContain('Website enquiry');
    expect(alerts).toContain('Sam Sample');

    // Staff can edit it without choosing who took an intake call yet; assigning someone clears the alert.
    const full = (await call(STAFF, 'GET', `/api/pncs/${p.id}`)).data.pnc;
    const edit = { name: full.name, email: full.email, phone: full.phone, status: 'New', urgency: 'Normal', caseType: full.caseType, assignedStaffId: staffId, nextAction: 'Call back', followUp: '', data: { ...full.data, intakeStaffId: null }, rev: full.rev };
    expect((await call(STAFF, 'PATCH', `/api/pncs/${p.id}`, edit)).status).toBe(200);
    expect(JSON.stringify((await call(STAFF, 'GET', '/api/attention')).data)).not.toContain('Sam Sample');
  });

  it('stops accepting submissions once switched off', async () => {
    expect((await call(OWNER, 'POST', `/api/web-intake/links/${linkId}/revoke`, {})).status).toBe(200);
    expect((await post(hookPath(url), advanced)).status).toBe(404);
    expect((await pncs()).some(x => x.name === 'Alex Example')).toBe(false);
  });

  it('still requires the intake person for PNCs entered by staff', async () => {
    const r = await call(STAFF, 'POST', '/api/pncs', { name: 'Typed Sample', status: 'New', data: {} });
    expect(r.status).toBe(400);
  });
});
