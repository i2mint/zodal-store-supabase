/**
 * The order of the writes of `createSupabaseBifurcatedProvider`: the row and the content are two writes
 * without a transaction. Each case checks what is still stored after the failure (#11, #13, #10).
 */
import { describe, expect, it } from 'vitest';
import * as testing from '@zodal/store/testing';
import type { ContractRow } from '@zodal/store/testing';
import { createSupabaseBifurcatedProvider, createSupabaseProvider, createSupabaseStorageBlobProvider } from '../src/index.js';
import { publicUrl } from '../src/storage-errors.js';
import { storage } from './fake-storage.js';
import { createMockSupabaseClient } from './mock-supabase.js';

type Doc = { id: string; name?: string; body?: unknown; thumb?: unknown };
type TableAnswer = { data: unknown; error: unknown; status?: number };

const REFUSED: TableAnswer = { data: null, error: { code: '42501', message: 'violates row-level security policy' }, status: 403 };
const DOWN: TableAnswer = { data: null, error: { message: 'TypeError: fetch failed' }, status: 0 };
const LOST: TableAnswer = { ...DOWN };
const MALFORMED: TableAnswer = { data: null, error: { code: 'PGRST100', message: 'failed to parse filter' }, status: 400 };
const KEPT: TableAnswer = { data: [], error: null, status: 200 }; // a delete that a policy keeps from the row

/** What the server reads of an id in an `in` list: the client puts one with `,` or a bracket in quotes, and escapes nothing. */
function asRead(id: string): string | undefined {
  const sent = /[,()]/.test(id) ? `"${id}"` : id;
  return sent.startsWith('"') ? /^"((?:[^"\\]|\\.)*)"$/.exec(sent)?.[1]!.replace(/\\(.)/g, '$1') : sent;
}

/** A table and a bucket. `table.answers` says what a kind of table request gets instead of its answer; `LOST`: it is done, and then the answer is lost. */
function make(rows: Doc[] = [], contents: Record<string, string> = {}, contentFields = ['body', 'thumb']) {
  const { client, objects, state } = storage();
  const mock = createMockSupabaseClient({ t: rows });
  const table: { answers: (kind: string) => TableAnswer | undefined; reads: (rows: any[]) => any[] } = { answers: () => undefined, reads: (rows) => rows };
  const from = (name: string) => {
    const builder = mock.from(name);
    let kind = 'select';
    let isMalformed = false;
    const proxy: any = new Proxy(builder, {
      get: (target, key: string) => {
        if (key === 'then') {
          const answer = table.answers(kind);
          const run = () => target.then((result: any) => (kind === 'select' && result.data ? { ...result, data: Array.isArray(result.data) ? table.reads(result.data) : table.reads([result.data])[0] } : result));
          if (isMalformed) {
            const refused = Promise.resolve(MALFORMED);
            return refused.then.bind(refused);
          }
          const given = answer === LOST ? run().then(() => answer) : answer ? Promise.resolve(answer) : run();
          return given.then.bind(given);
        }
        return (...given: unknown[]) => {
          let args = given;
          if (['insert', 'update', 'delete', 'upsert'].includes(key)) kind = key;
          if (key === 'in') {
            const ids = (args[1] as unknown[]).map((id) => (typeof id === 'string' ? asRead(id) : id));
            isMalformed = ids.includes(undefined);
            args = [args[0], ids];
          }
          target[key](...args);
          return proxy;
        };
      },
    });
    return proxy;
  };
  for (const [path, text] of Object.entries(contents)) objects.set(`b/${path}`, text);
  const both = { from, storage: client.storage };
  const provider = createSupabaseBifurcatedProvider<Doc>({ client: both as any, table: 't', storageBucket: 'b', contentFields });
  const held = () => Object.fromEntries([...objects].map(([path, value]) => [path.slice(2), value]));
  return { provider, table, state, objects, client: both, held, rows: () => mock.rows('t') as Doc[] };
}
const tick = () => new Promise((done) => setTimeout(done));
const failure = (call: Promise<unknown>) => call.then(() => { throw new Error('expected a rejection'); }, (error: any) => error);

describe('create', () => {
  it('deletes what it uploaded when the row is refused, or an upload fails', async () => {
    const { provider, table, state, held, rows } = make();
    table.answers = (kind) => (kind === 'insert' ? REFUSED : undefined);
    expect(await failure(provider.create({ id: '1', body: 'text', thumb: 'small' }))).toMatchObject({ message: 'Supabase error: violates row-level security policy', status: 403, code: '42501' });
    expect([held(), rows()]).toEqual([{}, []]);
    table.answers = () => undefined;
    state.fails = (method, path) => (method === 'POST' && path.endsWith('/thumb') ? { status: 503, text: 'down' } : undefined);
    expect(await failure(provider.create({ id: '1', body: 'text', thumb: 'small' }))).toMatchObject({ status: 503 });
    expect([held(), rows()]).toEqual([{}, []]);
  });

  it('keeps the content when the row is there after all: a lost answer, another create', async () => {
    const lost = make();
    lost.table.answers = (kind) => (kind === 'insert' ? LOST : undefined);
    await expect(lost.provider.create({ id: '1', name: 'a', body: 'text' })).rejects.toThrow(/fetch failed/);
    expect([lost.held(), lost.rows().map((row) => row.name)]).toEqual([{ '1/body': 'text' }, ['a']]);
    // A row that a policy hides: only the insert says that it is there.
    const hidden = make();
    hidden.table.answers = (kind) => (kind === 'insert' ? { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "t_pkey"' }, status: 409 } : { data: [], error: null });
    expect(await failure(hidden.provider.create({ id: '1', body: 'text' }))).toMatchObject({ code: '23505', status: 409 });
    expect(hidden.held()).toEqual({ '1/body': 'text' });
  });

  it('says what may be left when it cannot tell, or cannot delete it', async () => {
    const { provider, table, state, held } = make();
    table.answers = (kind) => (kind === 'insert' ? REFUSED : undefined);
    state.fails = (method) => (method === 'DELETE' ? { status: 503, text: 'down' } : undefined);
    expect((await failure(provider.create({ id: '1', body: 'text' }))).message).toBe(
      'Item 1 was not created, and content uploaded for it may be left (body): Supabase error: violates row-level security policy',
    );
    expect(held()).toEqual({ '1/body': 'text' });
  });

  it('deletes no content that it did not upload: the item of a row that a policy hides', async () => {
    const { provider, table, state, held } = make([], { '1/body': 'of the hidden row' });
    table.answers = (kind) => (kind === 'select' ? { data: [], error: null } : undefined);
    state.fails = (method) => (method === 'POST' ? { status: 413, body: { statusCode: '413', error: 'Payload too large', message: 'too large' } } : undefined);
    expect(await failure(provider.create({ id: '1', body: 'text' }))).toMatchObject({ status: 413 });
    expect(held()).toEqual({ '1/body': 'of the hidden row' });
  });

  it('deletes no content when it is not known whether it wrote it', async () => {
    const { provider, table, state, held } = make([], { '1/body': 'of the hidden row' });
    table.answers = (kind) => (kind === 'select' ? { data: [], error: null } : undefined);
    state.fails = (method) => (method === 'POST' ? { status: 503, text: 'down' } : undefined);
    expect(await failure(provider.create({ id: '1', body: 'text' }))).toMatchObject({ status: 503, message: expect.stringMatching(/may be left \(body\)/) });
    expect(held()).toEqual({ '1/body': 'of the hidden row' });
  });

  it('keeps the content when the insert has no answer: the row may still come', async () => {
    const { provider, table, held } = make();
    for (const answer of [DOWN, { data: null, error: { code: 'ECONNRESET', message: 'fetch failed' }, status: 0 }, { data: null, error: { message: 'upstream timed out' }, status: 504 }]) {
      table.answers = (kind) => (kind === 'insert' ? answer : undefined);
      expect((await failure(provider.create({ id: '1', body: 'text' }))).message).toMatch(/^Item 1 was not created, and content uploaded for it may be left \(body\)/);
      expect(held()).toEqual({ '1/body': 'text' });
    }
  });

  it('a value of another column that must be unique: takes the content back, or says that it cannot tell', async () => {
    const taken = (details?: string) => ({ data: null, error: { code: '23505', details, message: 'duplicate key value violates unique constraint "t_slug_key"' }, status: 409 });
    const { provider, table, held } = make();
    table.answers = (kind) => (kind === 'insert' ? taken('Key (slug)=(x) already exists.') : undefined);
    expect((await failure(provider.create({ id: '1', body: 'text' }))).message).toMatch(/^Supabase error: duplicate key/);
    expect(held()).toEqual({});
    table.answers = (kind) => (kind === 'insert' ? taken() : undefined); // row-level security: no details
    await expect(provider.create({ body: 'text' })).rejects.toThrow(/^Supabase error/); // no other item can have the id it made
    expect(held()).toEqual({});
    await expect(provider.create({ id: '1', body: 'text' })).rejects.toThrow(/may be left/);
    expect(held()).toEqual({ '1/body': 'text' });
    table.answers = (kind) => (kind === 'insert' ? taken('Key (id)=(1) already exists.') : undefined);
    await expect(provider.create({ id: '1', body: 'text' })).rejects.toThrow(/^Supabase error/);
    expect(held()).toEqual({ '1/body': 'text' });
  });

  it('uploads nothing when it is given a reference', async () => {
    const { provider, held } = make();
    await expect(provider.create({ id: '1', body: 'text', thumb: { _tag: 'ContentRef', field: 'thumb', itemId: '2' } })).rejects.toThrow(/not content/);
    expect(held()).toEqual({});
  });
});

describe('update and setContent', () => {
  it('store nothing under an id that has no item', async () => {
    const { provider, held } = make();
    for (const write of [provider.update('1', { body: 'text' }), provider.update('1', { name: 'a', body: 'text' }), provider.setContent!('1', 'body', 'text')]) {
      await expect(write).rejects.toMatchObject({ name: 'NotFound' });
    }
    expect(held()).toEqual({});
  });

  it('keep the content when the row is refused, or cannot be read', async () => {
    const { provider, table, held } = make([{ id: '1', name: 'a' }], { '1/body': 'old' });
    table.answers = (kind) => (kind === 'update' ? REFUSED : undefined);
    await expect(provider.update('1', { name: 'b', body: 'new' })).rejects.toMatchObject({ status: 403 });
    table.answers = () => DOWN;
    const down = await failure(provider.update('1', { body: 'new' }));
    expect(down.message).toMatch(/fetch failed/);
    expect(down.status).toBeUndefined();
    await expect(provider.setContent!('1', 'body', 'new')).rejects.toThrow(/fetch failed/);
    expect(held()).toEqual({ '1/body': 'old' });
  });

  it('say what was written when the content then fails, and can be repeated', async () => {
    const { provider, state, held, rows } = make([{ id: '1', name: 'a', body_mime: null, body_size: null, thumb_mime: null, thumb_size: null } as Doc], { '1/body': 'old', '1/thumb': 'old' });
    state.fails = (method, path) => (method === 'POST' && path.endsWith('/thumb') ? { status: 503, text: 'down' } : undefined);
    const change = { name: 'b', body: 'new', thumb: 'new' };
    expect(await failure(provider.update('1', change))).toMatchObject({ message: expect.stringMatching(/^Item 1 was updated in part \(written: name, body\), and its thumb may be the new one: Storage upload failed for thumb/), status: 503 });
    expect(held()).toEqual({ '1/body': 'new', '1/thumb': 'old' });
    state.fails = () => undefined;
    await provider.update('1', change);
    expect(held()).toEqual({ '1/body': 'new', '1/thumb': 'new' });
    expect(rows()[0]).toMatchObject({ name: 'b', body_mime: 'text/plain', thumb_mime: 'text/plain' });
  });

  it('put nothing back over what another writer changed meanwhile', async () => {
    const { provider, client, state, rows } = make([{ id: '1', name: 'a', body_mime: 'text/plain', body_size: 3 } as Doc], { '1/body': 'old' });
    let isTheirs = false;
    state.fails = (method) => {
      if (method !== 'POST') return undefined;
      if (!isTheirs) void client.from('t').update({ body_mime: 'application/json', body_size: 9 }).eq('id', '1').then(() => {});
      isTheirs = true;
      return { status: 413, body: { statusCode: '413', error: 'Payload too large', message: 'too large' } };
    };
    await tick();
    expect(await failure(provider.update('1', { body: 'mine' }))).toMatchObject({ status: 413 });
    expect(rows()[0]).toMatchObject({ body_mime: 'application/json', body_size: 9 });
  });

  it('say that the content may be the new one when the upload has no answer', async () => {
    const { provider, state, rows } = make([{ id: '1', name: 'a', body_mime: 'text/plain', body_size: 3 } as Doc], { '1/body': 'old' });
    state.fails = (method) => (method === 'POST' ? { status: 503, text: 'down' } : undefined);
    expect((await failure(provider.update('1', { body: 'mine' }))).message).toMatch(/^Item 1 was not updated, and its body may be the new one: /);
    expect(rows()[0]).toMatchObject({ body_mime: 'text/plain', body_size: 3 });
  });

  it('name the columns that cannot be put back, for `select` leaves them out', async () => {
    const { provider, table, state } = make([{ id: '1', name: 'a', body_mime: 'text/plain', body_size: 3 } as Doc], { '1/body': 'old' });
    table.reads = (found) => found.map(({ id, name }) => ({ id, name }));
    state.fails = (method) => (method === 'POST' ? { status: 413, body: { statusCode: '413', error: 'Payload too large', message: 'too large' } } : undefined);
    expect((await failure(provider.update('1', { body: 'mine' }))).message).toMatch(/^Item 1 was updated in part \(written: body_mime/);
  });

  it('write the row once: a policy may refuse a second change', async () => {
    const { provider, table, held, rows } = make([{ id: '1', name: 'draft' }], { '1/body': 'old' });
    let writes = 0;
    table.answers = (kind) => (kind === 'update' && ++writes > 1 ? KEPT : undefined);
    expect(await provider.update('1', { name: 'published', body: 'new' })).toMatchObject({ name: 'published' });
    expect([held(), rows()]).toEqual([{ '1/body': 'new' }, [{ id: '1', name: 'published', body_mime: 'text/plain', body_size: 3 }]]);
  });

  it('put back what the row said of the content when the new one is refused', async () => {
    const seed = { id: '1', name: 'a', body_mime: 'text/plain', body_size: 3 };
    const { provider, table, state, held, rows } = make([seed as Doc], { '1/body': 'old' });
    state.fails = (method) => (method === 'POST' ? { status: 413, body: { statusCode: '413', error: 'Payload too large', message: 'too large' } } : undefined);
    const big = new Blob(['12345678'], { type: 'image/png' });
    expect((await failure(provider.update('1', { body: big }))).message).toMatch(/^Storage upload failed for body/); // nothing was changed
    expect([held(), rows()]).toEqual([{ '1/body': 'old' }, [seed]]);
    let writes = 0;
    table.answers = (kind) => (kind === 'update' && ++writes > 1 ? REFUSED : undefined);
    expect((await failure(provider.update('1', { name: 'b', body: big }))).message).toMatch(/^Item 1 was updated in part \(written: name, body_mime, body_size\)/);
    expect(held()).toEqual({ '1/body': 'old' });
  });

  it('store bytes and a Blob under the type that is asked for', async () => {
    const { provider, objects } = make([{ id: '1' }]);
    for (const [content, mimeType, type] of [[new Uint8Array([1]), 'image/png', 'image/png'], [new Blob(['x'], { type: 'image/gif' }), undefined, 'image/gif'], [new Blob(['x'], { type: 'image/gif' }), 'image/png', 'image/png']] as const) {
      await provider.setContent!('1', 'body', content, { mimeType });
      expect((objects.get('b/1/body') as Blob).type).toBe(type);
    }
  });

  it('setContent with ifAbsent keeps what is there, and stores what is not', async () => {
    const { provider, held } = make([{ id: '1' }], { '1/body': 'first' });
    expect(provider.getCapabilities!()).toMatchObject({ contentIfAbsent: 'atomic' });
    expect(await provider.setContent!('1', 'body', 'second', { ifAbsent: true })).toMatchObject({ _tag: 'ContentRef', field: 'body', itemId: '1' });
    await provider.setContent!('1', 'thumb', 'small', { ifAbsent: true });
    expect(held()).toEqual({ '1/body': 'first', '1/thumb': 'small' });
    await provider.setContent!('1', 'body', 'second');
    expect(held()).toEqual({ '1/body': 'second', '1/thumb': 'small' });
  });
});

describe('updateMany (#13)', () => {
  it('with a reference to the content of one item changes none', async () => {
    const { provider, held, rows } = make([{ id: '1', name: 'a' }, { id: '2', name: 'b' }], { '1/body': 'one', '2/body': 'two' });
    const own = (await provider.getOne('1')).body;
    await expect(provider.updateMany(['1', '2'], { name: 'Renamed', body: own })).rejects.toThrow(/not content/);
    expect(rows().map((row) => row.name)).toEqual(['a', 'b']);
    expect(held()).toEqual({ '1/body': 'one', '2/body': 'two' });
    expect((await provider.updateMany(['1', 'x'], { name: 'Renamed', body: own })).map((row) => row.name)).toEqual(['Renamed']);
    expect(held()).toEqual({ '1/body': 'one', '2/body': 'two' });
  });

  it('of the blob provider too', async () => {
    const { client, held } = make([], { '1/body': 'one', '2/body': 'two' });
    const blobs = createSupabaseStorageBlobProvider<Doc>({ client: client as any, bucket: 'b', contentFields: ['body', 'thumb'] });
    await expect(blobs.updateMany(['1', '2'], { thumb: 'new', body: { _tag: 'ContentRef', field: 'body', itemId: '1' } })).rejects.toThrow(/not content/);
    expect(held()).toEqual({ '1/body': 'one', '2/body': 'two' });
  });

  it('reaches every item, however many', async () => {
    const all = Array.from({ length: 250 }, (_, i) => ({ id: `r${i}`, name: 'a' }));
    const { provider, rows } = make(all);
    const ids = all.map((row) => row.id);
    expect(await provider.updateMany(ids, { name: 'b' })).toHaveLength(250);
    await provider.deleteMany(ids);
    expect(rows()).toEqual([]);
  });
});

describe('delete', () => {
  it('leaves the content of an id that has no item, or that it cannot read', async () => {
    const { provider, table, held } = make([{ id: '2' }], { '1/body': 'of another table', '2/body': 'two' });
    await expect(provider.delete('1')).rejects.toMatchObject({ name: 'NotFound' });
    await provider.deleteMany(['1']);
    table.answers = () => DOWN;
    await expect(provider.delete('2')).rejects.toThrow(/fetch failed/);
    await expect(provider.deleteMany(['2'])).rejects.toThrow(/fetch failed/);
    expect(held()).toEqual({ '1/body': 'of another table', '2/body': 'two' });
  });

  it('says so when a policy keeps the row, whose content is gone', async () => {
    const seed = () => make([{ id: '1' }, { id: '2' }], { '1/body': 'one', '2/body': 'two' });
    const one = seed();
    one.table.answers = (kind) => (kind === 'delete' ? KEPT : undefined);
    const error = await failure(one.provider.delete('1'));
    expect(error.message).toBe('Any content of 1 was deleted, but not the row: it is still there (does a policy allow the delete?)');
    expect(error.name).toBe('Error'); // not NotFound: the item is there
    expect([one.held(), one.rows().map((row) => row.id)]).toEqual([{ '2/body': 'two' }, ['1', '2']]);
    const many = seed();
    many.table.answers = (kind) => (kind === 'delete' ? KEPT : undefined);
    await expect(many.provider.deleteMany(['1', '2'])).rejects.toThrow('Any content of 1, 2 was deleted, but not the row: it is still there');
    many.table.answers = (kind) => (kind === 'delete' ? REFUSED : undefined);
    await expect(many.provider.deleteMany(['1'])).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/^Any content of 1 was deleted, but not the row: Supabase error/) });
  });

  it('says that it is not confirmed when there is no answer, and leaves the items of the next requests', async () => {
    const all = Array.from({ length: 101 }, (_, i) => ({ id: `r${i}` }));
    const { provider, table, held } = make(all, Object.fromEntries(all.map(({ id }) => [`${id}/body`, id])));
    table.answers = (kind) => (kind === 'delete' ? LOST : undefined);
    await expect(provider.deleteMany(all.map((row) => row.id))).rejects.toThrow(/^Any content of r0, .* was deleted, and it is not confirmed that the row was: Supabase error: TypeError: fetch failed/);
    expect(held()).toEqual({ 'r100/body': 'r100' });
  });

  it('is repeated after a failure of the row delete, also when a cache still has the content (#10)', async () => {
    const { provider, table, state, held, rows } = make([{ id: '1' }], { '1/body': 'text' });
    state.isCached = true;
    await provider.getContent!('1', 'body');
    table.answers = (kind) => (kind === 'delete' ? DOWN : undefined);
    await expect(provider.delete('1')).rejects.toThrow(/fetch failed/);
    table.answers = () => undefined;
    await provider.delete('1');
    expect([held(), rows()]).toEqual([{}, []]);
  });
});

describe('ids', () => {
  it.each(['what?', 'a b', 'a+b&c', 'plain'])('%s: stored, read and deleted under itself', async (id) => {
    const { provider, held } = make([{ id: 'other' }], { 'what': 'another' });
    const before = held();
    await provider.create({ id, body: 'text', thumb: 'small' });
    expect(held()).toEqual({ ...before, [`${id}/body`]: 'text', [`${id}/thumb`]: 'small' });
    expect(await (await provider.getContent!(id, 'body') as Blob).text()).toBe('text');
    await provider.delete(id);
    expect(held()).toEqual(before);
  });

  it.each(['a%20b', 'c#', 'a\\b', 'é'])('%s: refused by Storage, and nothing is stored under another id', async (id) => {
    const { provider, held, rows } = make([{ id: 'a b' }], { 'a b/body': 'another' });
    await expect(provider.create({ id, body: 'text' })).rejects.toThrow(/Invalid key/);
    expect([held(), rows()]).toEqual([{ 'a b/body': 'another' }, [{ id: 'a b' }]]);
  });

  /** A server that writes the ids of its rows in its own way. */
  const written = (as: (id: string) => unknown, rows: Doc[], contents: Record<string, string>) => {
    const made = make(rows, contents);
    made.table.reads = (found) => found.map((row) => ({ ...row, id: as(row.id) }));
    return made;
  };

  it('a big number that JSON rounds to the id of another item: only the one that was named goes', async () => {
    const [named, other] = ['9007199254740993', '9007199254740992'];
    const { provider, held, rows } = written(Number, [{ id: named }, { id: other }], { [`${named}/body`]: 'named', [`${other}/body`]: 'other' });
    await provider.deleteMany([named]);
    expect([held(), rows()]).toEqual([{ [`${other}/body`]: 'other' }, [{ id: other }]]);
  });

  it('an id that the server writes in another way: its content goes with it', async () => {
    const { provider, held, rows } = written((id) => id.toLowerCase(), [{ id: 'AB-1' }, { id: 'AB-2' }], { 'AB-1/body': 'one', 'AB-2/body': 'two' });
    await provider.deleteMany(['AB-1', 'x']);
    expect([held(), rows()]).toEqual([{ 'AB-2/body': 'two' }, [{ id: 'AB-2' }]]);
  });

  it('a server that gives fewer rows than there are, or none and no error: no item is taken for missing', async () => {
    const all = Array.from({ length: 80 }, (_, i) => ({ id: `r${i}` }));
    const { provider, table, rows } = make(all);
    table.reads = (found) => found.slice(0, 50);
    await provider.deleteMany(all.map((row) => row.id));
    expect(rows()).toEqual([]);
    table.answers = () => ({ data: null, error: null, status: 404 });
    for (const call of [provider.deleteMany(['1']), provider.updateMany(['1'], { name: 'a' }), provider.create({ id: '1', body: 'text' })]) await expect(call).rejects.toThrow(/neither rows nor an error/);
  });

  it('deleteMany finds the items also when `select` leaves the id out', async () => {
    const { client, held, rows } = make([{ id: '1', name: 'a' }], { '1/body': 'one' });
    await createSupabaseBifurcatedProvider<Doc>({ client: client as any, table: 't', storageBucket: 'b', contentFields: ['body'], select: 'name' }).deleteMany(['1']);
    expect([held(), rows()]).toEqual([{}, []]);
  });

  it.each(['"x"', 'a\\,b', 'a,"b'])('an id that the client does not escape in a list goes, and no other: %s', async (id) => {
    const others = ['x', 'a,b', 'a'];
    const all = () => make([...others, id].map((one) => ({ id: one })), { [`${encodeURIComponent(id)}/body`]: 'text' });
    const one = all();
    await one.provider.delete(id);
    expect(one.rows().map((row) => row.id)).toEqual(others);
    const two = all();
    await two.provider.deleteMany([id, 'a']);
    expect(two.rows().map((row) => row.id)).toEqual(['x', 'a,b']);
  });

  it('a public URL names the object', () => {
    const { client } = storage();
    for (const id of ['a%20b', 'what?', 'c#', 'é è', 'plain']) {
      const url = new URL(publicUrl(client as any, 'b', `${id}/body`)!);
      expect([decodeURIComponent(url.pathname), url.search, url.hash]).toEqual([`/storage/v1/object/public/b/${id}/body`, '', '']);
    }
  });

  it('the blob provider stores nothing without an id', async () => {
    const { client, held } = make();
    const blobs = createSupabaseStorageBlobProvider<Doc>({ client: client as any, bucket: 'b', contentFields: ['body'] });
    await expect(blobs.create({ body: 'text' })).rejects.toThrow(/without an id/);
    expect(held()).toEqual({});
  });
});

/** The sign-in merge of `@zodal/store` waits with a record that was refused, and tries another again (zodal#258). */
it('a table error has the status and the code of the answer', async () => {
  const answer = (value: TableAnswer) => {
    const builder: any = new Proxy({}, { get: (_t, key) => (key === 'then' ? Promise.resolve(value).then.bind(Promise.resolve(value)) : () => builder) });
    return createSupabaseProvider<Doc>({ client: { from: () => builder } as any, table: 't' });
  };
  for (const call of [(p: any) => p.create({}), (p: any) => p.update('1', { name: 'a' }), (p: any) => p.updateMany(['1'], { name: 'a' }), (p: any) => p.delete('1'), (p: any) => p.deleteMany(['1']), (p: any) => p.upsert({ id: '1' }), (p: any) => p.getOne('1'), (p: any) => p.getList({})]) {
    expect(await failure(call(answer(REFUSED)))).toMatchObject({ status: 403, code: '42501', message: 'Supabase error: violates row-level security policy' });
    expect((await failure(call(answer(DOWN)))).status).toBeUndefined();
  }
});

it('what is not about the record is not said to be refused: a bad token, a lock, a database that is read-only', async () => {
  const { provider, table, state } = make([{ id: '1' }]);
  const upload = (body: object) => { state.fails = () => ({ status: 400, body }); return failure(provider.setContent!('1', 'body', 'x')); };
  expect(await upload({ statusCode: '403', error: 'Unauthorized', message: 'jwt expired' })).toMatchObject({ status: 401 });
  expect(await upload({ statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy' })).toMatchObject({ status: 403 });
  expect((await upload({ statusCode: '423', error: 'ResourceLocked', message: 'locked' })).status).toBeUndefined();
  table.answers = () => ({ data: null, error: { code: '25006', message: 'cannot execute UPDATE in a read-only transaction' }, status: 405 });
  const error = await failure(provider.update('1', { name: 'a' }));
  expect([error.status, error.code]).toEqual([undefined, '25006']);
});

const cases = await testing.contentContract({
  toBytes: async (content: unknown) => new Uint8Array(await (content as Blob).arrayBuffer()),
  make: (seed: ContractRow[]) => {
    const mock = createMockSupabaseClient({ items: seed });
    const { client } = storage();
    return createSupabaseBifurcatedProvider<ContractRow>({ client: { from: mock.from, storage: client.storage } as any, table: 'items', storageBucket: 'b', contentFields: ['body'], searchColumns: ['name'] });
  },
});
describe('createSupabaseBifurcatedProvider: the content contract', () => {
  for (const c of cases) (c.skip ? it.skip : it)(c.name, c.run);
});
