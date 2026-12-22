import { describe, it, expect } from 'vitest';
import { createSupabaseProvider } from '../src/index.js';
import { matchedNoRow } from '../src/not-found.js';
import { createMockSupabaseClient } from './mock-supabase.js';

type Row = { id: string; name: string };

/** `isNotFound` of @zodal/store 0.3.0 knows the error by its name (zodal#183). */
describe('a missing row rejects with NotFound', () => {
  const make = (idField = 'id') => createSupabaseProvider<Row>({ client: createMockSupabaseClient() as any, table: 't', idField });

  it('getOne, update, delete', async () => {
    const p = make();
    const expected = { name: 'NotFound', id: 'x', message: 'Item not found: x' };
    await expect(p.getOne('x')).rejects.toMatchObject(expected);
    await expect(p.update('x', { name: 'b' })).rejects.toMatchObject(expected);
    await expect(p.delete('x')).rejects.toMatchObject(expected);
  });

  it('several rows with one id are not a missing row', async () => {
    const p = make('name');
    await p.create({ id: '1', name: 'same' });
    await p.create({ id: '2', name: 'same' });
    await expect(p.getOne('same')).rejects.toThrow(/Supabase error/);
  });

  it('reads the details PostgREST sends, in the words of each version; without them it is not known', () => {
    expect(matchedNoRow({ code: 'PGRST116', details: 'The result contains 0 rows' })).toBe(true);
    expect(matchedNoRow({ code: 'PGRST116', details: 'Results contain 0 rows, application/vnd.pgrst.object+json requires 1 row' })).toBe(true);
    expect(matchedNoRow({ code: 'PGRST116', details: 'Results contain 2 rows, application/vnd.pgrst.object+json requires 1 row' })).toBe(false);
    expect(matchedNoRow({ code: 'PGRST116' })).toBe(false);
    expect(matchedNoRow({ code: 'PGRST116', details: 'The result contains 2 rows' })).toBe(false);
    expect(matchedNoRow({ code: 'PGRST205', details: null })).toBe(false); // no such table
  });
});
