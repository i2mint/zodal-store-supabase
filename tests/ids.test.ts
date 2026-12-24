/**
 * Ids that PostgREST or PostgreSQL reads in another way than they are written, and what a row says of its
 * content after a write (#15).
 */
import { describe, expect, it } from 'vitest';
import { applyFilter, createSupabaseBifurcatedProvider, createSupabaseProvider } from '../src/index.js';
import { toLogicTree } from '../src/filter-translator.js';
import { uuidAsWritten } from '../src/storage-errors.js';
import { table } from './fake-postgrest.js';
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

/** A table that reads ids as PostgREST does, and a bucket. */
function served(rows: Doc[], contents: Record<string, string> = {}, type?: 'text' | 'uuid' | 'numeric', options: object = {}) {
  const { client: { storage: bucket }, objects, state: bucketState } = storage();
  for (const [path, text] of Object.entries(contents)) objects.set(`b/${path}`, text);
  const t = table(rows, type);
  const client = { from: (name: string) => t.client.from(name), storage: bucket } as any;
  const provider = createSupabaseBifurcatedProvider<Doc>({ client, table: 't', storageBucket: 'b', contentFields: ['body'], ...options });
  const held = () => Object.fromEntries([...objects].map(([path, value]) => [path.slice(2), value]));
  return { ...t, provider, bucketState, plain: createSupabaseProvider<Doc>({ client, table: 't' }), held };
}

describe('an id that a list has to be written for', () => {
  const ids = ['"x"', 'a\\,b', 'a,"b', 'back\\slash', 'x', 'a,b', 'a', ' a', '\ta', 'a ', '(b)', ''];
  const rows = () => ids.map((id) => ({ id, name: 'old' }));

  it.each(ids)('%j names itself and no other row', async (id) => {
    for (const named of [[id], [id, 'x'], ['x', id, id]]) {
      const t = served(rows());
      const others = ids.filter((other) => !named.includes(other));
      expect(await t.plain.updateMany(named, { name: 'new' })).toHaveLength(new Set(named).size);
      expect(t.rows.filter((row) => row.name === 'old').map((row) => row.id)).toEqual(others);
      const list = (filter: object) => applyFilter(t.client.from('t').select('*') as any, filter as any) as unknown as Promise<{ data: Doc[] }>;
      expect((await list({ field: 'id', operator: 'in', value: named })).data).toHaveLength(new Set(named).size);
      await t.plain.deleteMany(named);
      expect(t.rows.map((row) => row.id)).toEqual(others);
    }
  });

  it.each(ids.filter((id) => id !== '\ta'))('%j: its item is deleted with its content, and no other', async (id) => {
    for (const drop of ['delete', 'deleteMany'] as const) {
      const path = (one: string) => `${one}/body`.replace(/^\//, '');
      const t = served(rows(), Object.fromEntries(ids.map((one) => [path(one), one])));
      await (drop === 'delete' ? t.provider.delete(id) : t.provider.deleteMany([id]));
      expect(t.rows.map((row) => row.id)).toEqual(ids.filter((other) => other !== id));
      expect(Object.keys(t.held())).toEqual(ids.filter((other) => other !== id).map(path));
    }
  });

  it('is written with escapes in every request, and an ordinary list as the client writes it', async () => {
    const t = served(rows());
    const list = ['a"b', 'c\\d', 'e,f', 'plain'];
    await t.plain.updateMany(list, { name: 'x' });
    await t.plain.updateMany(list, {});
    await t.plain.deleteMany(list);
    await t.plain.deleteMany(['e,f', 'plain']);
    const written = 'in.("a\\"b","c\\\\d","e,f","plain")';
    expect(t.asked).toEqual([`PATCH ${written}`, `GET ${written}`, `DELETE ${written}`, 'DELETE in.("e,f",plain)']);
  });

  it('the empty text alone is compared with the column, which refuses it when it is of another type', async () => {
    const t = served([], {}, 'uuid');
    await expect(t.plain.deleteMany([''])).rejects.toMatchObject({ code: '22P02' });
    expect(t.asked).toEqual(['DELETE eq.']);
  });

  it('the empty text alone is no empty list in a filter, whichever way it is asked', () => {
    const [isIn, isNotIn] = (['in', 'notIn'] as const).map((operator) => ({ field: 'id', operator, value: [''] }));
    expect([toLogicTree(isIn!), toLogicTree(isNotIn!), toLogicTree({ not: isNotIn! })]).toEqual(['id.eq.""', 'id.not.eq.""', 'id.eq.""']);
    const calls: unknown[] = [];
    const query = new Proxy({}, { get: (_, key) => (...args: unknown[]) => void calls.push([key, ...args]) });
    applyFilter(query, isIn!);
    applyFilter(query, isNotIn!);
    expect(calls).toEqual([['eq', 'id', ''], ['neq', 'id', '']]);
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

  it('has the size in bytes', async () => {
    const { provider, rows } = make([row()], { '1/body': 'old' });
    expect(await provider.setContent!('1', 'body', 'é')).toMatchObject({ size: 2 });
    expect(rows()).toEqual([row({ body_size: 2 })]);
  });

  it('a row that a policy lets nobody update is not called missing', async () => {
    const t = served([row({ body_mime: null, body_size: null })], { '1/body': 'old' });
    t.state.isReadOnly = true;
    await expect(t.provider.setContent!('1', 'body', 'new')).rejects.toMatchObject({ name: 'Error', status: 403, message: expect.stringMatching(/^The row of item 1 can be read, but was not updated/) });
    expect(t.held()).toEqual({ '1/body': 'old' });
    await expect(t.provider.setContent!('2', 'body', 'new')).rejects.toMatchObject({ name: 'NotFound' });
  });

  it('a row that is deleted before its update is missing', async () => {
    const t = served([row()], { '1/body': 'old' });
    t.state.isGoneAtUpdate = true;
    await expect(t.provider.setContent!('1', 'body', 'new')).rejects.toMatchObject({ name: 'NotFound' });
  });

  it('is read once when the table has no columns for it', async () => {
    const t = served([{ id: '1' }]);
    await t.provider.setContent!('1', 'body', 'text');
    expect(t.asked).toEqual(['GET eq.1']);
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

  describe('content stored under the id as it was given', () => {
    const url = (id: string) => `http://supabase.test/storage/v1/object/public/b/${id}/body`;
    const seed = (more: object = {}, options: object = {}) =>
      served([{ id: lower, body_mime: 'text/plain', body_size: 3, body_url: url(upper), ...more }], { [`${upper}/body`]: 'old' }, 'uuid', options);

    it.each([
      ['setContent', (p: ReturnType<typeof seed>['provider']) => p.setContent!(upper, 'body', 'newer')],
      ['setContent with the id of the row', (p: ReturnType<typeof seed>['provider']) => p.setContent!(lower, 'body', 'newer')],
      ['update', async (p: ReturnType<typeof seed>['provider']) => (await p.update(upper, { body: 'newer' })).body],
      ['updateMany', async (p: ReturnType<typeof seed>['provider']) => (await p.updateMany([lower, upper], { body: 'newer' }))[0]!.body],
    ])('is replaced by %s, and so is its URL', async (_, change) => {
      const { provider, rows, held } = seed();
      expect(await change(provider)).toMatchObject({ itemId: lower, size: 5, url: url(lower) });
      expect(rows).toEqual([{ id: lower, body_mime: 'text/plain', body_size: 5, body_url: url(lower) }]);
      expect(held()).toEqual({ [`${lower}/body`]: 'newer' });
    });

    it('a URL that is not of that content stays', async () => {
      const { provider, rows } = seed({ body_url: 'https://cdn.test/x' });
      await provider.setContent!(upper, 'body', 'newer');
      expect(rows[0]!.body_url).toBe('https://cdn.test/x');
    });

    it.each([
      ['on another host', url(upper).replace('supabase.test', 'api.test'), url(lower).replace('supabase.test', 'api.test')],
      ['with a query', `${url(upper)}?v=1`, `${url(lower)}?v=1`],
      ['with braces', url(`%7B${upper}%7D`), url(lower)],
    ])('a URL %s is moved too', async (_, before, after) => {
      const { provider, rows, held } = seed({ body_url: before });
      expect(await provider.setContent!(upper, 'body', 'newer')).toMatchObject({ url: after });
      expect([rows[0]!.body_url, held()]).toEqual([after, { [`${lower}/body`]: 'newer' }]);
    });

    it('stays while a URL that cannot be moved names it, or it is not known what the row has there', async () => {
      const signed = `${url(upper).replace('/public/', '/sign/')}?token=x`;
      for (const t of [seed({ body_url: signed }), seed({}, { select: 'id,body_mime,body_size' })]) {
        const [{ body_url }] = t.rows as [Doc];
        await t.provider.update(upper, { body: 'newer' });
        expect(t.held()).toEqual({ [`${upper}/body`]: 'old', [`${lower}/body`]: 'newer' });
        expect(t.rows[0]!.body_url).toBe(body_url);
      }
    });

    it('a URL that the caller gives is written, but for the one of content that has moved', async () => {
      const { provider, rows, held } = seed();
      const read = await provider.getOne(lower);
      await provider.update(upper, { body: 'newer', body_url: 'https://cdn.test/new' });
      expect([rows[0]!.body_url, held()]).toEqual(['https://cdn.test/new', { [`${lower}/body`]: 'newer' }]);
      await provider.update(upper, { ...read, body: 'b' });
      expect(rows[0]!.body_url).toBe(url(lower));
      await provider.update(upper, { ...read, name: 'n' });
      expect(rows[0]).toMatchObject({ body_url: url(lower), name: 'n' });
    });

    it.each([
      ['a policy hides the object', url(upper), {}],
      ['the content was never in this bucket', `https://files.test/${upper}/body`, {}],
      ['it is of another bucket', url(upper).replace('/b/', '/archive/'), { [`${lower}/body`]: 'x' }],
      ['Storage does not answer', url(upper), { [`${lower}/body`]: 'x' }],
    ])('its URL stays in an update of the rest when %s', async (why, body_url, contents) => {
      const { provider, rows, bucketState } = served([{ id: lower, body_url }], contents, 'uuid');
      if (why.startsWith('Storage')) bucketState.fails = () => ({ status: 503, body: { message: 'down' } });
      await provider.update(lower, { ...(await provider.getOne(lower)), name: 'n' });
      expect(rows).toEqual([{ id: lower, body_url, name: 'n' }]);
    });

    it.each([
      ['in another folder', url(`docs/${upper}`)],
      ['with a signature', `https://s3.test/b/${upper}/body?X-Amz-Signature=x`],
    ])('a URL %s is not moved, and its object stays', async (_, body_url) => {
      const { provider, rows, held } = seed({ body_url });
      await provider.setContent!(lower, 'body', 'newer');
      expect([rows[0]!.body_url, held()]).toEqual([body_url, { [`${upper}/body`]: 'old', [`${lower}/body`]: 'newer' }]);
    });

    it('goes though the query of its URL has the id too', async () => {
      const { provider, rows, held } = seed({ body_url: `${url(upper)}?download=${upper}.txt` });
      await provider.setContent!(lower, 'body', 'newer');
      expect([rows[0]!.body_url, held()]).toEqual([`${url(lower)}?download=${upper}.txt`, { [`${lower}/body`]: 'newer' }]);
    });

    it('is left with its URL by an update of the rest', async () => {
      const { provider, rows, held } = seed();
      await provider.update(upper, { ...(await provider.getOne(lower)), name: 'n' });
      expect([rows[0]!.body_url, held()]).toEqual([url(upper), { [`${upper}/body`]: 'old' }]);
    });

    it('goes also when the content of a second field is refused', async () => {
      const { provider, rows, held, bucketState } = seed({ more_url: null }, { contentFields: ['body', 'more'] });
      bucketState.fails = (method, path) => (method === 'POST' && path.endsWith('more') ? REFUSED_UPLOAD : undefined);
      await expect(provider.update(lower, { body: 'newer', more: 'x' })).rejects.toThrow(/updated in part \(written: body/);
      expect([rows[0]!.body_url, held()]).toEqual([url(lower), { [`${lower}/body`]: 'newer' }]);
    });

    it('a URL that names nothing is made right by ifAbsent', async () => {
      const t = served([{ id: lower, body_url: url(upper) }], {}, 'uuid');
      expect(await t.provider.setContent!(lower, 'body', 'new', { ifAbsent: true })).toMatchObject({ url: url(lower) });
      expect(t.rows[0]!.body_url).toBe(url(lower));
      t.rows[0]!.body_url = url(upper);
      expect(await t.provider.setContent!(lower, 'body', 'two', { ifAbsent: true })).toMatchObject({ url: url(lower) });
      expect([t.rows[0]!.body_url, t.held()]).toEqual([url(lower), { [`${lower}/body`]: 'new' }]);
    });

    it('in a column of text, a URL that names another id is left alone', async () => {
      const t = served([{ id: lower, body_url: url(upper) }], { [`${upper}/body`]: 'of another' });
      await t.provider.setContent!(lower, 'body', 'new');
      expect([t.rows[0]!.body_url, t.held()]).toEqual([url(upper), { [`${upper}/body`]: 'of another', [`${lower}/body`]: 'new' }]);
    });

    it('is left as it is by ifAbsent, whichever form is given', async () => {
      const { provider, held, rows } = seed();
      expect(await provider.setContent!(lower, 'body', 'newer', { ifAbsent: true })).toMatchObject({ size: 3, url: url(upper) });
      expect([held(), rows[0]!.body_url]).toEqual([{ [`${upper}/body`]: 'old' }, url(upper)]);
    });

    it('is left as it is by ifAbsent, and its URL is given', async () => {
      const { provider, held, rows } = seed({ body_url: null });
      expect(await provider.setContent!(upper, 'body', 'newer', { ifAbsent: true })).toMatchObject({ itemId: lower, size: 3, url: url(upper) });
      expect([held(), rows[0]!.body_size]).toEqual([{ [`${upper}/body`]: 'old' }, 3]);
    });
  });

  it('an answer without a body is not taken for that of another column', async () => {
    const t = served([{ id: lower }], { [`${lower}/body`]: 'text' }, 'uuid');
    t.state.isLost = true;
    await expect(t.provider.getContent!(upper, 'body')).rejects.toThrow(/neither rows nor an error/);
    expect(await (await t.provider.getContent!(upper, 'body') as Blob).text()).toBe('text');
  });

  it('a column of numbers refuses the question too, and is not one of uuids', async () => {
    const id = '12345678901234567890123456789012';
    const t = served([{ id }], { [`${id}/body`]: 'text' }, 'numeric');
    await t.provider.delete(id);
    expect([t.rows, t.held()]).toEqual([[], {}]);
  });

  it('only what PostgreSQL reads as a uuid is one', () => {
    const digits = lower.replace(/-/g, '');
    expect([upper, `{${lower}}`, digits, digits.replace(/(.{4})(?=.)/g, '$1-')].map(uuidAsWritten)).toEqual(Array(4).fill(lower));
    expect([digits.replace(/^(.)/, '$1-'), `${lower}-`, `-${lower}`, `{${lower}`, digits.slice(1), ''].map(uuidAsWritten)).toEqual(Array(6).fill(undefined));
  });
});
