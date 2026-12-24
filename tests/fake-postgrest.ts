/**
 * The real table client of `@supabase/supabase-js` over one small in-memory table that reads the filters of its
 * `id` as PostgREST does: the mock of `mock-supabase.ts` gets the values themselves, and so cannot show an id that
 * the client writes in one way and the server reads in another.
 */
import { createClient } from '@supabase/supabase-js';
import { uuidAsWritten } from '../src/storage-errors.js';

type Row = { id: string; [column: string]: unknown };

/** The elements of `(a,"b,c")`. Spaces after the bracket are skipped, and a list of the empty text alone is empty. */
function readList(text: string): string[] {
  let rest = text.replace(/^\([ \t]*/, '').replace(/\)$/, '');
  const values: string[] = [];
  for (;;) {
    const quoted = /^"((?:[^"\\]|\\.)*)"(?=,|$)/.exec(rest);
    const [read] = quoted ?? /^[^,)]*/.exec(rest)!;
    if (!/^(,|$)/.test(rest.slice(read.length))) throw new Error(`PostgREST does not read the list ${text}`);
    values.push(quoted ? quoted[1]!.replace(/\\(.)/g, '$1') : read);
    if (read.length === rest.length) return values.length === 1 && values[0] === '' ? [] : values;
    rest = rest.slice(read.length + 1);
  }
}

/** `type`: that of the id column. `state.isLost`: the next request gets a 404 without a body; `state.isReadOnly`: a policy hides the rows from an update; `state.isGoneAtUpdate`: they are deleted just before one. */
export function table(rows: Row[], type: 'text' | 'uuid' | 'numeric' = 'text') {
  const state = { isLost: false, isReadOnly: false, isGoneAtUpdate: false };
  const asked: string[] = [];
  const read = (id: string) => (type === 'uuid' ? uuidAsWritten(id) : type === 'numeric' && Number.isNaN(Number(id)) ? undefined : id);
  const fetch = (async (url: string, init: { method: string; headers?: HeadersInit; body?: string }) => {
    const { searchParams } = new URL(url);
    const filter = searchParams.get('id');
    const columns = searchParams.get('select')?.split(',') ?? ['*'];
    const shown = (row: Row) => (columns.includes('*') ? row : Object.fromEntries(Object.entries(row).filter(([column]) => columns.includes(column))));
    asked.push(`${init.method} ${filter}`);
    if (state.isLost) {
      state.isLost = false;
      return new Response('', { status: 404 });
    }
    const ids = (filter?.startsWith('in.') ? readList(filter.slice(3)) : [filter!.slice(3)]).map(read);
    if (ids.includes(undefined)) return Response.json({ code: '22P02', message: `invalid input syntax for type ${type}` }, { status: 400 });
    if (init.method === 'PATCH' && state.isGoneAtUpdate) rows.length = 0;
    const found = init.method === 'PATCH' && state.isReadOnly ? [] : rows.filter((row) => ids.includes(row.id));
    if (init.method === 'PATCH') for (const row of found) Object.assign(row, JSON.parse(init.body!));
    if (init.method === 'DELETE') for (const row of found) rows.splice(rows.indexOf(row), 1);
    if (!new Headers(init.headers).get('accept')?.includes('pgrst.object')) return Response.json(found.map(shown), { headers: { 'content-range': `0-0/${found.length}` } });
    return found.length === 1 ? Response.json(shown(found[0]!)) : Response.json({ code: 'PGRST116', details: `The result contains ${found.length} rows`, message: 'no single row' }, { status: 406 });
  }) as unknown as typeof globalThis.fetch;
  const client = createClient('http://supabase.test', 'key', { global: { fetch }, auth: { persistSession: false, autoRefreshToken: false } });
  return { client, rows, state, asked };
}
