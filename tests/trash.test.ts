/**
 * `withTrash` (zodal#156) over a provider that filters, sorts and pages on the server (zodal#162):
 * the PostgREST mock evaluates each query, so the counts and pages below are the backend's. Skipped
 * until the installed `@zodal/store` ships `withTrash` (0.3).
 */
import { describe, expect, it } from 'vitest';
import * as store from '@zodal/store';
import { providerContract, type ContractRow } from '@zodal/store/testing';
import { createSupabaseProvider } from '../src/provider.js';
import { createMockSupabaseClient } from './mock-supabase.js';

const withTrash = (store as any).withTrash as ((provider: unknown, options: object) => any) | undefined;
type Row = { id: string; name: string; plays: number; deletedAt?: string | null };
const DAY = '2026-01-01T00:00:00.000Z';
const seed = (): Row[] => Array.from({ length: 7 }, (_, i) => ({ id: `r${i}`, name: `Row ${i}`, plays: i, deletedAt: null }));
const over = <T extends Record<string, any>>(rows: T[], onRows: (sent: number) => void = () => {}) => {
  const provider = createSupabaseProvider<T>({ client: createMockSupabaseClient({ items: rows }) as any, table: 'items', searchColumns: ['name'] });
  const getList: typeof provider.getList = async (params) => {
    const answer = await provider.getList(params);
    onRows(answer.data.length);
    return answer;
  };
  return withTrash!({ ...provider, getList }, { stamp: () => DAY });
};
const ids = (rows: Row[]) => rows.map((r) => r.id);

describe.skipIf(!withTrash)('withTrash over a server-side provider', () => {
  it('pages, totals, filters and searches leave the Trash out, on the server', async () => {
    const sent: number[] = [];
    const p = over(seed(), (n) => sent.push(n));
    expect(p.getCapabilities!().softDelete).toBe(true);
    await p.deleteMany(['r1', 'r3']);
    sent.length = 0;
    const params = { sort: [{ id: 'plays', desc: true }], pagination: { page: 2, pageSize: 2 } };
    const page = await p.getList(params);
    expect([ids(page.data), page.total]).toEqual([['r4', 'r2'], 5]);
    expect(sent).toEqual([2]); // the server sent the page, not the table
    const either = { or: [{ field: 'plays', operator: 'eq', value: 1 }, { field: 'plays', operator: 'gte', value: 5 }] } as never;
    expect(ids((await p.getList({ filter: either, sort: [{ id: 'plays', desc: false }] })).data)).toEqual(['r5', 'r6']); // r1 is in the Trash
    expect([(await p.getList({ search: 'Row 3' })).total, (await p.getList({ search: 'Row 4' })).total]).toEqual([0, 1]);
    const trashed = await p.trashed.getList({ sort: [{ id: 'plays', desc: false }], pagination: { page: 1, pageSize: 1 } });
    expect([ids(trashed.data), trashed.total]).toEqual([['r1'], 2]);
    expect(trashed.data[0].deletedAt).toBe(DAY);
    await expect(p.getOne('r1')).rejects.toThrow();
  });

  it('restores, purges and empties', async () => {
    const p = over(seed());
    await p.deleteMany(['r1', 'r3', 'r5']);
    expect(await p.restore(['r1'])).toEqual(['r1']);
    expect((await p.getOne('r1')).name).toBe('Row 1');
    await p.purge(['r3']);
    expect(ids((await p.trashed.getList({})).data)).toEqual(['r5']);
    expect(await p.emptyTrash()).toBe(1);
    expect([(await p.getList({})).total, (await p.trashed.getList({})).total]).toEqual([5, 0]);
  });
});

const cases = withTrash ? await providerContract({ make: (rows) => over<ContractRow>(rows) }) : [];
describe.skipIf(!withTrash)('withTrash over a server-side provider: the DataProvider contract', () => {
  for (const c of cases) (c.skip ? it.skip : it)(c.name, c.run);
});
