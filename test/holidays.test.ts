import { env } from './env';
import { describe, expect, it } from 'vitest';
import { app } from '../src/worker/index';
import { canadianHolidays, whereText } from '../src/shared/holidays';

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

  it('puts them on the team calendar for everyone', async () => {
    const res = await app.request('/api/calendar?month=2026-12', { headers: { 'x-dev-user': 'owner@example.test' } }, env);
    const items = ((await res.json()) as { items: Record<string, string>[] }).items.filter(i => i.category === 'Statutory holiday');
    expect(items.map(i => [i.date, i.title])).toEqual([['2026-12-25', 'Christmas Day'], ['2026-12-26', 'Boxing Day (Federal, ON)']]);
  });
});
