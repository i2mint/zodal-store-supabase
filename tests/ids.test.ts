/**
 * Ids that PostgREST or PostgreSQL reads in another way than they are written, and what a row says of its
 * content after a write (#15).
 */
import { describe, expect, it } from 'vitest';
import { applyFilter, createSupabaseBifurcatedProvider, createSupabaseProvider } from '../src/index.js';
import { uuidAsWritten } from '../src/storage-errors.js';
import { createClient } from '@supabase/supabase-js';
import { storage } from './fake-storage.js';
import { createMockSupabaseClient } from './mock-supabase.js';

type Doc = { id: string; name?: string; body?: unknown; [column: string]: unknown };

const NOT_A_UUID = { data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' }, status: 400 };

/** A table and a bucket; `isUuid`: its id column is of that type. `asked` counts the requests for what is not a uuid, `refuses` keeps rows from an update. */
function make(rows: Doc[], contents: Record<string, string> = {}, { isUuid = false } = {}) {
  const { client, objects, state } = storage();
  const mock = createMockSupabaseClient({ t: rows });
  const table = { asked: 0, refuses: false };
  const from = (name: string) => {
    let answer: unknown;
    const read = (id: unknown): unknown => {
      const uuid = isUuid ? uuidAsWritten(String(id)) : String(id);
      if (uuid === undefined) answer = NOT_A_UUID;
      return uuid ?? id;
    };
    const proxy: any = new Proxy(mock.from(name), {
      get: (target: any, key: string) => {
        if (key === 'then') return answer ? Promise.resolve(answer).then.bind(Promise.resolve(answer)) : target.then.bind(target);
        return (...args: any[]) => {
          if (key === 'eq' && args[1] === 'not a uuid') table.asked++;
          if (key === 'eq') args = [args[0], read(args[1])];
          if (key === 'in') args = [args[0], args[1].map(read)];
          if (key === 'insert') args = [{ ...args[0], id: read(args[0].id) }];
          if (key === 'update' && table.refuses) answer = { data: null, error: { code: '42501', message: 'refused' }, status: 403 };
          target[key](...args);
          return proxy;
        };
      },
    });
    return proxy;
  };
  for (const [path, text] of Object.entries(contents)) objects.set(`b/${path}`, text);
  const provider = createSupabaseBifurcatedProvider<Doc>({ client: { from, storage: client.storage } as any, table: 't', storageBucket: 'b', contentFields: ['body'] });
  const held = () => Object.fromEntries([...objects].map(([path, value]) => [path.slice(2), value]));
  return { provider, table, state, held, rows: () => mock.rows('t') as Doc[] };
}

const REFUSED_UPLOAD = { status: 413, body: { statusCode: '413', error: 'Payload too large', message: 'too large' } };

describe('an id with a quote or a backslash', () => {
  const ids = ['"x"', 'a\\,b', 'a,"b', 'back\\slash', 'x', 'a,b', 'a', '(b)', ''];

  /** The real client, and the URLs that it asks for. */
  const real = () => {
    const urls: URL[] = [];
    const fetch = (async (url: string) => { urls.push(new URL(url)); return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }); }) as unknown as typeof globalThis.fetch;
    const client = createClient('http://supabase.test', 'key', { global: { fetch }, auth: { persistSession: false, autoRefreshToken: false } });
    return { client, urls };
  };

  it('names itself and no other row in updateMany and deleteMany', async () => {
    for (const named of ids) {
      const mock = createMockSupabaseClient({ t: ids.map((id) => ({ id, name: 'old' })) });
      const provider = createSupabaseProvider<Doc>({ client: { from: mock.from } as any, table: 't' });
      expect(await provider.updateMany([named, 'a'], { name: 'new' })).toHaveLength(named === 'a' ? 1 : 2);
      expect((mock.rows('t') as Doc[]).filter((row) => row.name === 'new').map((row) => row.id).sort()).toEqual([...new Set([named, 'a'])].sort());
      await provider.deleteMany([named]);
      expect((mock.rows('t') as Doc[]).map((row) => row.id)).toEqual(ids.filter((id) => id !== named));
    }
  });

  it('is sent with escapes by the real client, for a write, a read and a filter', async () => {
    const { client, urls } = real();
    const provider = createSupabaseProvider<Doc>({ client, table: 't' });
    const list = ['a"b', 'c\\d', 'e,f', 'plain'];
    await provider.updateMany(list, { name: 'x' });
    await provider.updateMany(list, {});
    await provider.deleteMany(list);
    await applyFilter(client.from('t').select('*') as any, { field: 'id', operator: 'in', value: list });
    expect(urls.map((url) => url.searchParams.get('id'))).toEqual(Array(4).fill('in.("a\\"b","c\\\\d","e,f","plain")'));
  });
});

describe('what the row says of its content', () => {
  const row = (more: object = {}) => ({ id: '1', body_mime: 'text/plain', body_size: 3, ...more });

  it('is that of the content that setContent stores', async () => {
    const { provider, rows } = make([row()], { '1/body': 'old' });
    const ref = await provider.setContent!('1', 'body', new Blob(['12345'], { type: 'image/png' }));
    expect(ref).toMatchObject({ field: 'body', itemId: '1', mimeType: 'image/png', size: 5 });
    expect(rows()).toEqual([row({ body_mime: 'image/png', body_size: 5 })]);
  });

  it('is put back when Storage refuses the content, and kept when the row is refused', async () => {
    const { provider, state, table, rows, held } = make([row()], { '1/body': 'old' });
    state.fails = (method) => (method === 'POST' ? REFUSED_UPLOAD : undefined);
    await expect(provider.setContent!('1', 'body', '12345', { mimeType: 'text/html' })).rejects.toThrow(/^Storage upload failed for body/);
    expect(rows()).toEqual([row()]);
    state.fails = () => undefined;
    table.refuses = true;
    await expect(provider.setContent!('1', 'body', '12345')).rejects.toMatchObject({ status: 403 });
    expect([rows(), held()]).toEqual([[row()], { '1/body': 'old' }]);
  });

  it('is written with ifAbsent only when the content was stored', async () => {
    const there = make([row()], { '1/body': 'old' });
    expect(await there.provider.setContent!('1', 'body', '12345', { ifAbsent: true })).toMatchObject({ size: 3 });
    expect(there.rows()).toEqual([row()]);
    const absent = make([row({ body_mime: null, body_size: null })]);
    expect(await absent.provider.setContent!('1', 'body', '12345', { ifAbsent: true })).toMatchObject({ size: 5 });
    expect(absent.rows()).toEqual([row({ body_size: 5 })]);
    const refused = make([row({ body_mime: null, body_size: null })]);
    refused.table.refuses = true;
    await expect(refused.provider.setContent!('1', 'body', '12345', { ifAbsent: true })).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/^The body of item 1 was stored, but the row/) });
  });

  it('is not written to a table that has no such columns', async () => {
    const { provider, table, rows } = make([{ id: '1' }]);
    table.refuses = true;
    await provider.setContent!('1', 'body', 'text');
    await provider.setContent!('1', 'body', 'text', { ifAbsent: true });
    expect(rows()).toEqual([{ id: '1' }]);
  });

  it('has a size of 0 for an empty value', async () => {
    const { provider, rows } = make([row()], { '1/body': 'old' });
    expect((await provider.update('1', { body: '' })).body).toMatchObject({ size: 0 });
    expect(rows()).toEqual([row({ body_size: 0 })]);
  });
});

describe('an update with an id', () => {
  it('that is another one is refused, and nothing is written', async () => {
    const seed = [{ id: '1', name: 'a' }, { id: '2', name: 'b' }];
    const { provider, rows, held } = make(seed, { '1/body': 'one' });
    await expect(provider.update('1', { id: '3', name: 'c', body: 'new' })).rejects.toThrow('The id of item 1 cannot be changed (to 3): its content is stored under it');
    await expect(provider.updateMany(['1', '2'], { id: '1', name: 'c' })).rejects.toThrow(/id of item 2 cannot be changed/);
    expect([rows(), held()]).toEqual([seed, { '1/body': 'one' }]);
  });

  it('that is its own is an update of the rest', async () => {
    const { provider, rows } = make([{ id: '1', name: 'a' }]);
    expect(await provider.update('1', { id: '1', name: 'b' })).toMatchObject({ id: '1', name: 'b' });
    expect(await provider.update('1', { id: 1 as any, name: 'c' })).toMatchObject({ name: 'c' });
    expect(rows()).toEqual([{ id: '1', name: 'c' }]);
  });
});

describe('an id in a uuid column', () => {
  const [lower, upper] = ['0a1b2c3d-0000-4000-8000-00000000000a', '0A1B2C3D-0000-4000-8000-00000000000A'];

  it.each([upper, `{${lower}}`, lower.replace(/-/g, '')])('%s: its content is stored, read, replaced and deleted under the id of the row', async (id) => {
    const { provider, table, rows, held } = make([], {}, { isUuid: true });
    const made = await provider.create({ id, body: 'text' });
    expect([made.id, held()]).toEqual([lower, { [`${lower}/body`]: 'text' }]);
    expect(made.body).toMatchObject({ itemId: lower, url: expect.stringContaining(lower) });
    for (const one of [id, lower]) expect(await (await provider.getContent!(one, 'body') as Blob).text()).toBe('text');
    await provider.update(id, { id, name: 'a', body: made.body });
    await provider.updateMany([id, lower], { body: 'two' });
    await provider.setContent!(id, 'body', 'three');
    expect([held(), rows().length]).toEqual([{ [`${lower}/body`]: 'three' }, 1]);
    await provider.deleteMany([id]);
    expect([held(), rows(), table.asked]).toEqual([{}, [], 1]);
  });

  it('content that was stored under the id as it was given is still read, and goes with the item', async () => {
    const seed = () => make([{ id: lower }], { [`${upper}/body`]: 'text' }, { isUuid: true });
    const { provider } = seed();
    expect(await (await provider.getContent!(upper, 'body') as Blob).text()).toBe('text');
    for (const drop of [(p: typeof provider) => p.delete(upper), (p: typeof provider) => p.deleteMany([lower, upper])]) {
      const { provider: one, held, rows } = seed();
      await drop(one);
      expect([held(), rows()]).toEqual([{}, []]);
    }
  });

  it('in a column of text the two are two ids', async () => {
    const { provider, held, table } = make([{ id: lower }, { id: upper }], { [`${lower}/body`]: 'one', [`${upper}/body`]: 'two' });
    expect(await (await provider.getContent!(upper, 'body') as Blob).text()).toBe('two');
    await provider.deleteMany([upper]);
    expect([held(), table.asked]).toEqual([{ [`${lower}/body`]: 'one' }, 1]);
  });

  it('a question that fails is asked again', async () => {
    const { provider, table } = make([{ id: lower }], { [`${lower}/body`]: 'text' }, { isUuid: true });
    const answer = NOT_A_UUID.error.code;
    NOT_A_UUID.error.code = '57014';
    await expect(provider.getContent!(upper, 'body')).rejects.toMatchObject({ code: '57014' });
    NOT_A_UUID.error.code = answer;
    expect(await (await provider.getContent!(upper, 'body') as Blob).text()).toBe('text');
    expect(table.asked).toBe(2);
  });
});
