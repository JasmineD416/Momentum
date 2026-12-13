import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/worker/env';
import { app } from '../src/worker/index';
import { env } from './env';

// Made-up people only.
const OWNER = 'owner@example.test';


type Json = Record<string, any>;

async function call(user: string, method: string, path: string, body?: unknown, e: Env = env) {
  const res = await app.request(path, {
    method,
    headers: { 'x-dev-user': user, 'content-type': 'application/json', origin: 'http://localhost' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, e);
  const data = (res.headers.get('content-type') || '').includes('json') ? ((await res.json()) as Json) : ({} as Json);
  return { status: res.status, data };
}

/** Rows numbered 1, 2, 3 … in the order added: each new one is one more than the one before. */
const consecutive = (nums: unknown[]) => nums.every((n, i) => typeof n === 'number' && (i === 0 || n === (nums[i - 1] as number) + 1));

describe('No. on every list', () => {
  it('numbers task tracker tasks per person', async () => {
    const me = (await call(OWNER, 'GET', '/api/me')).data;
    const myId = (me.member ?? me).id as string;
    const ids: string[] = [];
    for (const title of ['ZZTEST task C', 'ZZTEST task A', 'ZZTEST task B']) ids.push((await call(OWNER, 'POST', `/api/trackers/${myId}`, { taskDate: '2026-12-13', title })).data.id);
    const tasks = (await call(OWNER, 'GET', `/api/trackers/${myId}`)).data.tasks as Json[];
    expect(consecutive(ids.map(id => tasks.find(t => t.id === id)!.number))).toBe(true);
  });

  it('numbers clients, lawyers, marketing contacts and fax contacts in the order added', async () => {
    const cases: [string, string, (i: number) => Json, string][] = [
      ['/api/clients', '/api/clients', i => ({ lastName: `ZZTEST${i}`, firstName: 'Client' }), 'clients'],
      ['/api/counsel', '/api/counsel', i => ({ name: `ZZTEST Lawyer ${i}` }), 'counsel'],
      ['/api/marketing/contacts', '/api/marketing/contacts', i => ({ name: `ZZTEST Mk ${i}` }), 'contacts'],
      ['/api/fax/contacts', '/api/fax/contacts', i => ({ organization: `ZZTEST Fax ${i}`, fax: `416-555-01${10 + i}` }), 'contacts'],
    ];
    for (const [add, list, make, key] of cases) {
      const ids: string[] = [];
      for (const i of [1, 2, 3]) {
        const r = await call(OWNER, 'POST', add, make(i));
        expect(r.status, add).toBe(201);
        ids.push(r.data.id);
      }
      const rows = (await call(OWNER, 'GET', list)).data[key] as Json[];
      const nums = ids.map(id => rows.find(x => x.id === id)?.number);
      expect(consecutive(nums), `${add} ${JSON.stringify(nums)}`).toBe(true);
    }
  });
});
