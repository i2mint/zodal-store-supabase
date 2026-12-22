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

  it('an update that sets nothing gives the row as it is', async () => {
    const p = make();
    await p.create({ id: '1', name: 'a' });
    for (const nothing of [{}, { name: undefined }]) {
      expect(await p.update('1', nothing)).toEqual({ id: '1', name: 'a' });
      expect(await p.updateMany(['1', 'x'], nothing)).toEqual([{ id: '1', name: 'a' }]);
      await expect(p.update('x', nothing)).rejects.toMatchObject({ name: 'NotFound' });
    }
  });

  it('an answer with neither rows nor an error (a 404 without a body) is a failure, not an empty table', async () => {
    const answer = Promise.resolve({ data: null, error: null, count: null });
    const builder: any = new Proxy({}, { get: (_t, key) => (key === 'then' ? answer.then.bind(answer) : () => builder) });
    const p = createSupabaseProvider<Row>({ client: { from: () => builder } as any, table: 't' });
    const calls = [() => p.getList({}), () => p.getOne('x'), () => p.create({ name: 'a' }), () => p.update('x', { name: 'a' }), () => p.updateMany(['x'], { name: 'a' }), () => p.delete('x'), () => p.deleteMany(['x']), () => p.upsert!({ id: 'x', name: 'a' })];
    for (const call of calls) await expect(call()).rejects.toThrow(/neither rows nor an error/);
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
