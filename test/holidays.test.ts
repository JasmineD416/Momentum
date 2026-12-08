import { env } from './env';
import { describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { canadianHolidays, usHolidays, whereText } from '../src/shared/holidays';

const day = (y: number, name: string) => canadianHolidays(y).find(h => h.name === name)?.date;

describe('Canadian statutory holidays', () => {
  it('calculates the moving holidays on the right dates', () => {
    expect([day(2025, 'Good Friday'), day(2026, 'Good Friday'), day(2027, 'Good Friday')]).toEqual(['2025-04-18', '2026-04-03', '2027-03-26']);
    expect([day(2025, 'Victoria Day'), day(2026, 'Victoria Day'), day(2027, 'Victoria Day'), day(2032, 'Victoria Day')]).toEqual(['2025-05-19', '2026-05-18', '2027-05-24', '2032-05-24']);
    expect([day(2026, 'Family Day'), day(2027, 'Family Day')]).toEqual(['2026-02-16', '2027-02-15']);
    expect([day(2026, 'Civic Holiday'), day(2026, 'Labour Day'), day(2026, 'Thanksgiving'), day(2026, 'Discovery Day')]).toEqual(['2026-08-03', '2026-09-07', '2026-10-12', '2026-08-17']);
    expect(day(2027, 'Thanksgiving')).toBe('2027-10-11');
  });

  it('says where each one applies', () => {
    const h = canadianHolidays(2026);
    expect(whereText(h.find(x => x.name === 'Canada Day')!.where)).toBe('all of Canada');
    expect(whereText(h.find(x => x.name === 'Remembrance Day')!.where)).toBe('not MB, ON, QC');
    expect(whereText(h.find(x => x.name === 'Boxing Day')!.where)).toBe('Federal, ON');
    expect(h.find(x => x.name === 'National Day for Truth and Reconciliation')!.where).toContain('MB');
  });

  it('calculates US federal holidays', () => {
    const us = (y: number) => Object.fromEntries(usHolidays(y).map(h => [h.name, h.date]));
    expect(us(2026)).toMatchObject({ 'Martin Luther King Jr. Day': '2026-01-19', 'Washington’s Birthday (Presidents Day)': '2026-02-16', 'Memorial Day': '2026-05-25', Juneteenth: '2026-06-19', 'Labor Day': '2026-09-07', 'Columbus Day': '2026-10-12', 'Thanksgiving Day': '2026-11-26' });
    expect(us(2027)).toMatchObject({ 'Martin Luther King Jr. Day': '2027-01-18', 'Memorial Day': '2027-05-31', 'Thanksgiving Day': '2027-11-25' });
    expect(usHolidays(2026)).toHaveLength(11);
  });

  it('puts them on the team calendar for everyone', async () => {
    const res = await app.request('/api/calendar?month=2026-12', { headers: { 'x-dev-user': 'owner@example.test' } }, env);
    const items = ((await res.json()) as { items: Record<string, string>[] }).items.filter(i => ['Statutory holiday', 'US holiday'].includes(i.category));
    expect(items.map(i => [i.date, i.title, i.category])).toEqual([['2026-12-25', 'Christmas Day', 'Statutory holiday'], ['2026-12-25', 'Christmas Day', 'US holiday'], ['2026-12-26', 'Boxing Day (Federal, ON)', 'Statutory holiday']]);
  });
});
