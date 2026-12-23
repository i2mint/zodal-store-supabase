/**
 * The real Storage client of `@supabase/supabase-js` over a small in-memory Storage server, for the tests
 * that depend on what is asked and answered: `state.fails` says what a request gets instead of its answer,
 * `state.isKept` which objects no policy allows to delete. Reads of an object can come from a cache.
 */
import { createClient } from '@supabase/supabase-js';

export type Answer = { status: number; body?: unknown; text?: string };

export const NO_OBJECT: Answer = { status: 400, body: { statusCode: '404', error: 'not_found', message: 'Object not found' } };
export const NO_BUCKET: Answer = { status: 400, body: { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' } };
export const DUPLICATE: Answer = { status: 400, body: { statusCode: '409', error: 'Duplicate', message: 'The resource already exists' } };

/** What Storage accepts as the name of an object. */
const VALID_KEY = /^[\w/!\-.*'() &$@=;:+,?]*$/;

/** What a request body holds: the client wraps a Blob in a form. */
const contentOf = (body: any): unknown => (body instanceof FormData ? [...body.values()].at(-1) : body);

export function storage() {
  const objects = new Map<string, unknown>();
  /** Set to keep the answers to reads of an object, as a browser or a CDN does. */
  const cache = new Map<string, unknown>();
  const state = { fails: (_method: string, _path: string): Answer | Error | undefined => undefined, isKept: (_path: string) => false, isCached: false };
  const fetch = (async (url: string, init: { method: string; headers?: HeadersInit; body?: any }) => {
    const path = decodeURIComponent(new URL(url).pathname.replace('/storage/v1/object/', ''));
    const failure = state.fails(init.method, path.replace(/^info\//, ''));
    if (failure instanceof Error) throw failure;
    const reply = (a: Answer) => new Response(a.text ?? JSON.stringify(a.body), { status: a.status });
    if (failure) return reply(failure);
    if (init.method === 'POST') {
      if (!VALID_KEY.test(path)) return reply({ status: 400, body: { statusCode: '400', error: 'InvalidKey', message: `Invalid key: ${path}` } });
      if (objects.has(path) && new Headers(init.headers).get('x-upsert') !== 'true') return reply(DUPLICATE);
      objects.set(path, contentOf(init.body));
      return reply({ status: 200, body: { Key: path, Id: '1' } });
    }
    if (init.method === 'DELETE') {
      const { prefixes } = JSON.parse(init.body);
      // As Storage does: what no policy allows to delete is left, and only missing from the answer.
      const removed = prefixes.filter((p: string) => !state.isKept(p) && objects.delete(`${path}/${p}`));
      return reply({ status: 200, body: removed.map((name: string) => ({ name })) });
    }
    if (path.startsWith('info/')) return objects.has(path.slice(5)) ? reply({ status: 200, body: { name: path.slice(5) } }) : reply(NO_OBJECT);
    if (state.isCached && objects.has(path)) cache.set(path, objects.get(path));
    const from = state.isCached ? cache : objects;
    return from.has(path) ? new Response(from.get(path) as string) : reply(NO_OBJECT);
  }) as unknown as typeof globalThis.fetch;
  const client = createClient('http://supabase.test', 'key', { global: { fetch }, auth: { persistSession: false, autoRefreshToken: false } });
  return { client, objects, state };
}
