import { describe, it, expect } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { createBifurcatedProvider, createInMemoryProvider } from '@zodal/store';
import { createSupabaseBifurcatedProvider, createSupabaseStorageBlobProvider } from '../src/index.js';
import { isMissingObject } from '../src/storage-errors.js';
import { createMockSupabaseClient } from './mock-supabase.js';

type Doc = { id: string; name?: string; body?: unknown; thumb?: unknown };
type Answer = { status: number; body?: unknown; text?: string };

const NO_OBJECT: Answer = { status: 400, body: { statusCode: '404', error: 'not_found', message: 'Object not found' } };
const NO_BUCKET: Answer = { status: 400, body: { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' } };

/** The real Storage client over a small Storage server: `fails` says what a request gets instead of its answer. */
function storage() {
  const objects = new Map<string, unknown>();
  const state = { fails: (_method: string, _path: string): Answer | Error | undefined => undefined };
  const fetch = (async (url: string, init: { method: string; body?: any }) => {
    const path = new URL(url).pathname.replace('/storage/v1/object/', '');
    const failure = state.fails(init.method, path);
    if (failure instanceof Error) throw failure;
    const reply = (a: Answer) => new Response(a.text ?? JSON.stringify(a.body), { status: a.status });
    if (failure) return reply(failure);
    if (init.method === 'POST') {
      objects.set(path, init.body);
      return reply({ status: 200, body: { Key: path, Id: '1' } });
    }
    if (init.method === 'DELETE') {
      const { prefixes } = JSON.parse(init.body);
      for (const p of prefixes) objects.delete(`${path}/${p}`);
      return reply({ status: 200, body: [] });
    }
    return objects.has(path) ? new Response(objects.get(path) as string) : reply(NO_OBJECT);
  }) as unknown as typeof globalThis.fetch;
  const client = createClient('http://supabase.test', 'key', { global: { fetch }, auth: { persistSession: false, autoRefreshToken: false } });
  return { client, objects, state };
}

const blobs = (client: any) => createSupabaseStorageBlobProvider<Doc>({ client, bucket: 'b', contentFields: ['body', 'thumb'] });
const text = async (blob: unknown) => (blob as Blob).text();

/** Only "Object not found" means "no content": any other failure let `ifAbsent` replace the content (#9). */
describe('an object that cannot be read or deleted is not a missing one', () => {
  const failures: [string, Answer | Error][] = [
    ['a missing bucket', NO_BUCKET],
    ['403', { status: 400, body: { statusCode: '403', error: 'Unauthorized', message: 'jwt expired' } }],
    ['503', { status: 503, text: 'upstream down' }],
    ['a 404 of something else', { status: 404, text: '<html>not found</html>' }],
    ['a lost connection', new TypeError('fetch failed')],
  ];

  it.each(failures)('%s: getOne and a bifurcated provider reject, and nothing is replaced', async (_name, failure) => {
    const { client, state } = storage();
    const provider = blobs(client);
    const beside = (idField: string) =>
      createBifurcatedProvider<any>({
        metadataProvider: createInMemoryProvider<any>([{ [idField]: '1', name: 'a' }], { idField }),
        contentProvider: provider as never,
        contentFields: ['body', 'thumb'],
        idField,
      });
    const both = beside('id');
    await provider.create({ id: '1', body: 'precious', thumb: 'small' });
    state.fails = (method, path) => (method === 'GET' && path.endsWith('/body') ? failure : undefined);
    await expect(provider.getOne('1')).rejects.toThrow(/Storage download failed for body/);
    await expect(both.getContent!('1', 'body')).rejects.toThrow(/Storage download failed/);
    await expect(both.setContent!('1', 'body', 'new', { ifAbsent: true })).rejects.toThrow(/Storage download failed/);
    await expect(beside('slug').setContent!('1', 'body', 'new', { ifAbsent: true })).rejects.toThrow(/Storage download failed/);
    state.fails = () => undefined;
    expect(await text(await both.getContent!('1', 'body'))).toBe('precious');
  });

  it('an object that is not there leaves its field out, and getList says whether an id is held', async () => {
    const provider = blobs(storage().client);
    await provider.create({ id: '1', thumb: 'small' });
    expect(Object.keys(await provider.getOne('1'))).toEqual(['id', 'thumb']);
    const held = async (id: string) => (await provider.getList({ filter: { field: 'id', operator: 'eq', value: id } })).total;
    expect([await held('1'), await held('2')]).toEqual([1, 0]);
    expect(await provider.getList({})).toEqual({ data: [], total: 0 });
    await expect(provider.getList({ filter: { field: 'name', operator: 'eq', value: '1' } })).rejects.toThrow(/no filter but/);
  });

  it.each(failures)('%s: delete and deleteMany reject', async (_name, failure) => {
    const { client, objects, state } = storage();
    const provider = blobs(client);
    await provider.create({ id: '1', body: 'text' });
    state.fails = (method) => (method === 'DELETE' ? failure : undefined);
    await expect(provider.delete('1')).rejects.toThrow(/Storage delete failed for 1\/body, 1\/thumb/);
    await expect(provider.deleteMany(['1'])).rejects.toThrow(/Storage delete failed/);
    state.fails = () => undefined;
    await provider.delete('1');
    await provider.delete('1'); // nothing there: no failure
    expect(objects.size).toBe(0);
  });

  it('createSupabaseBifurcatedProvider keeps an item whose content it cannot delete', async () => {
    const { client, objects, state } = storage();
    const mock = createMockSupabaseClient();
    const provider = createSupabaseBifurcatedProvider<Doc>({ client: { from: mock.from, storage: client.storage } as any, table: 't', storageBucket: 'b', contentFields: ['body'] });
    await provider.create({ id: '1', name: 'a', body: 'text' });
    state.fails = (method) => (method === 'DELETE' ? failures[1]![1] : undefined);
    await expect(provider.delete('1')).rejects.toThrow(/Storage delete failed/);
    await expect(provider.deleteMany(['1'])).rejects.toThrow(/Storage delete failed/);
    expect((await provider.getOne('1')).name).toBe('a');
    state.fails = () => undefined;
    await provider.delete('1');
    expect([objects.size, mock.rows('t')]).toEqual([0, []]);
  });

  it('reads the answer that older clients leave in the error', async () => {
    const older = (a: Answer) => ({ message: '{}', originalError: new Response(a.text ?? JSON.stringify(a.body), { status: a.status }) });
    expect(await isMissingObject(older(NO_OBJECT))).toBe(true);
    expect(await isMissingObject(older(NO_BUCKET))).toBe(false);
    expect(await isMissingObject(older({ status: 404, text: 'nope' }))).toBe(false);
    expect(await isMissingObject({ message: 'gone', statusCode: 'NoSuchKey' })).toBe(true);
    expect(await isMissingObject(null)).toBe(false);
  });
});
