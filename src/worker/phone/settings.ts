import { z } from 'zod';
import { LINE_KEYS, normalizeNumber, type LineKey, type RoutingConfig } from './routing';

/**
 * Phone settings, edited by administrators in Momentum (Phone Centre › Settings). The defaults are the reference
 * momentum-phone config/momentum.config.js. All times are Eastern (America/Toronto).
 */

/** `cell`: the number Twilio rings for this person ('' = none; Telnyx rings their softphone instead). */
export type Person = { key: string; name: string; memberId: string | null; cell?: string };
export type Line = { label: string; number: string; otherNumbers: string[]; greeting: string; greetingAudioUrl: string };
export interface PhoneSettings extends RoutingConfig {
  firmName: string;
  ringSeconds: number;
  people: Person[];
  lines: Record<LineKey, Line>;
  aiAssistantId: string;
  /** Refuse webhooks without a valid Telnyx signature (switch on once a test call shows Telnyx signs them). */
  requireSignature: boolean;
  /** Who handles intake (a person key): new callers' PNCs are assigned to them, and they get the missed-call, voicemail and AI-message alerts. */
  intakePerson: string | null;
  /** Other addresses that get the same alert emails. */
  alertEmails: string[];
  /** The sender of phone alert emails (an address on a domain verified in Amazon SES). '' = no emails. */
  notifyFromName: string;
  notifyFromEmail: string;
  /** Nightly call log and weekly numbers (Eastern time). Sent from the sender above. */
  reportEmails: string[];
  nightlyReport: boolean;
  nightlyTime: string;          // HH:MM, every day
  weeklyReport: boolean;
  weeklyDay: number;            // 1 = Monday … 7 = Sunday; covers the Monday–Sunday before
  weeklyTime: string;
}

const GREETING = 'Thank you for calling Momentum. All of our team members are helping other callers right now. ' +
  'Please leave your name, phone number and a short message after the tone, and we will call you back as soon as possible.';
const WEEKDAYS = [1, 2, 3, 4, 5];

export const DEFAULT_PHONE_SETTINGS: PhoneSettings = {
  firmName: 'Momentum',
  timezone: 'America/Toronto',
  ringSeconds: 20,
  people: [
    { key: 'nerissa', name: 'Nerissa', memberId: null },
    { key: 'jomel', name: 'Jomel', memberId: null },
    { key: 'rachelle', name: 'Rachelle', memberId: null },
  ],
  lines: {
    ontario: { label: 'Momentum Ontario', number: '', otherNumbers: [], greeting: GREETING, greetingAudioUrl: '' },
    alberta: { label: 'Momentum Alberta', number: '', otherNumbers: [], greeting: GREETING, greetingAudioUrl: '' },
  },
  shifts: [
    { name: 'Morning (Nerissa)', days: WEEKDAYS, start: '08:00', end: '11:00', primary: 'nerissa', backup: { ontario: null, alberta: 'rachelle' } },
    { name: 'Midday (Jomel)', days: WEEKDAYS, start: '11:00', end: '17:00', primary: 'jomel', backup: { ontario: 'nerissa', alberta: 'rachelle' } },
    { name: 'Evening (Jomel)', days: WEEKDAYS, start: '17:00', end: '20:00', primary: 'jomel', backup: { ontario: 'rachelle', alberta: 'rachelle' } },
  ],
  holidays: { ontario: [], alberta: [] },
  directLines: [],
  aiAssistantId: '',
  requireSignature: false,
  intakePerson: 'jomel',
  alertEmails: [],
  notifyFromName: 'Momentum Phones',
  notifyFromEmail: '',
  reportEmails: [],
  nightlyReport: true,
  nightlyTime: '21:00',
  weeklyReport: true,
  weeklyDay: 1,
  weeklyTime: '07:00',
};

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, 'must be a time like 08:00');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date (YYYY-MM-DD)');
const phone = z.string().trim().max(40).transform(normalizeNumber).refine(n => n === '' || /^\+1\d{10}$/.test(n), 'must be a 10-digit North American number');
const key = z.string().trim().regex(/^[a-z][a-z0-9_-]{0,30}$/, 'must be a short lowercase name, like jomel');

const lineInput = z.object({
  label: z.string().trim().min(1).max(60), number: phone,
  otherNumbers: z.array(phone).max(5).default([]).transform(a => a.filter(Boolean)),
  greeting: z.string().trim().min(1).max(1000),
  greetingAudioUrl: z.union([z.string().trim().regex(/^https:\/\/\S+$/i, 'must be an HTTPS link'), z.literal('')]).default(''),
});
const holidayList = z.array(date).max(100).default([]);

export const phoneSettingsInput = z.object({
  firmName: z.string().trim().min(1).max(80),
  ringSeconds: z.number().int().min(5, 'Ring time must be at least 5 seconds.').max(60, 'Ring time can be at most 60 seconds.'),
  people: z.array(z.object({ key, name: z.string().trim().min(1).max(60), memberId: z.string().nullable(), cell: phone.default('') })).min(1).max(20),
  lines: z.object({ ontario: lineInput, alberta: lineInput }),
  shifts: z.array(z.object({
    name: z.string().trim().min(1).max(60), days: z.array(z.number().int().min(1).max(7)).min(1), start: hhmm, end: hhmm,
    primary: key, backup: z.object({ ontario: key.nullable().default(null), alberta: key.nullable().default(null) }),
  })).max(30),
  holidays: z.object({ ontario: holidayList, alberta: holidayList }),
  directLines: z.array(z.object({ number: phone, person: key })).max(20).default([]),
  aiAssistantId: z.union([z.string().trim().regex(/^[A-Za-z0-9_.:-]{3,100}$/, 'doesn’t look like a Telnyx assistant ID'), z.literal('')]).default(''),
  requireSignature: z.boolean().default(false),
  intakePerson: key.nullable().default(null),
  alertEmails: z.array(z.string().trim().email('Alert emails must be email addresses.')).max(20).default([]),
  notifyFromName: z.string().trim().max(80).default('Momentum Phones'),
  notifyFromEmail: z.union([z.string().trim().email('The sender must be an email address.'), z.literal('')]).default(''),
  reportEmails: z.array(z.string().trim().email('Report recipients must be email addresses.')).max(20).default([]),
  nightlyReport: z.boolean().default(true),
  nightlyTime: hhmm.default('21:00'),
  weeklyReport: z.boolean().default(true),
  weeklyDay: z.number().int().min(1).max(7).default(1),
  weeklyTime: hhmm.default('07:00'),
}).superRefine((s, ctx) => {
  const keys = new Set(s.people.map(p => p.key));
  if (keys.size !== s.people.length) ctx.addIssue({ code: 'custom', message: 'Each person needs a different short name.' });
  const known = (k: string | null, where: string) => { if (k && !keys.has(k)) ctx.addIssue({ code: 'custom', message: `${where}: “${k}” isn’t one of the people listed.` }); };
  for (const sh of s.shifts) {
    if (sh.start >= sh.end) ctx.addIssue({ code: 'custom', message: `${sh.name}: the end time must be after the start time.` });
    known(sh.primary, sh.name);
    for (const k of LINE_KEYS) known(sh.backup[k] ?? null, sh.name);
  }
  for (const d of s.directLines) known(d.person, 'Direct line');
  known(s.intakePerson, 'Intake');
  const nums = [...LINE_KEYS.flatMap(k => [s.lines[k].number, ...s.lines[k].otherNumbers]), ...s.directLines.map(d => d.number)].filter(Boolean);
  if (new Set(nums).size !== nums.length) ctx.addIssue({ code: 'custom', message: 'Each line needs a different phone number.' });
});

export async function loadPhoneSettings(db: D1Database): Promise<PhoneSettings & { rev: number; updatedAt: string | null }> {
  const row = await db.prepare('SELECT data, rev, updated_at FROM phone_settings WHERE id = 1').first<{ data: string; rev: number; updated_at: string }>();
  const saved = row ? (JSON.parse(row.data) as Partial<PhoneSettings>) : {};
  const lines = Object.fromEntries(LINE_KEYS.map(k => [k, { ...DEFAULT_PHONE_SETTINGS.lines[k], ...saved.lines?.[k] }])) as Record<LineKey, Line>;
  return { ...DEFAULT_PHONE_SETTINGS, ...saved, lines, timezone: 'America/Toronto', rev: row?.rev ?? 0, updatedAt: row?.updated_at ?? null };
}
