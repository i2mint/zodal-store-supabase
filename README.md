# zodal-store-supabase

zodal DataProvider adapter for **Supabase** (PostgreSQL via PostgREST).

This is the **most capable adapter** in the zodal ecosystem -- it supports full server-side sort, filter, search, and pagination, all delegated to Supabase's PostgREST layer.

## Install

```bash
npm install @zodal/store-supabase @supabase/supabase-js @zodal/core @zodal/store zod
```

## Quick Start

```typescript
import { createClient } from '@supabase/supabase-js';
import { createSupabaseProvider } from '@zodal/store-supabase';

const supabase = createClient('https://your-project.supabase.co', 'your-anon-key');

const provider = createSupabaseProvider({
  client: supabase,
  table: 'projects',
  searchColumns: ['name', 'description'],
});

// List with server-side filtering, sorting, and pagination
const { data, total } = await provider.getList({
  filter: { field: 'status', operator: 'eq', value: 'active' },
  sort: [{ id: 'created_at', desc: true }],
  pagination: { page: 1, pageSize: 25 },
  search: 'dashboard',
});

// CRUD
const created = await provider.create({ name: 'New Project', status: 'active' });
const updated = await provider.update(created.id, { status: 'archived' });
await provider.delete(created.id);
```

## Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `client` | `SupabaseClient` | **required** | Supabase client instance |
| `table` | `string` | **required** | Database table name |
| `idField` | `string` | `'id'` | Primary key column name |
| `searchColumns` | `string[]` | `[]` | Columns to search with `ilike` |
| `select` | `string` | `'*'` | Column selection string |

## Capabilities

| Capability | Supported |
|------------|-----------|
| Server-side sort | Yes |
| Server-side filter | Yes |
| Server-side search | Yes (when `searchColumns` configured) |
| Server-side pagination | Yes (offset-based) |
| Create / Update / Delete | Yes |
| Bulk update / Bulk delete | Yes |
| Upsert | Yes |

### Supported Filter Operators

`eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `contains`, `startsWith`, `endsWith`, `in`, `notIn`, `arrayContains`, `arrayContainsAny`, `isNull`, `isNotNull`

Compound filters (`and`, `or`, `not`) are supported, nested to any depth. `and` chains sequentially; `or` and `not` become a PostgREST logic tree passed to `.or()` (`not` over a compound is sent as `or=(not.or(...))` / `or=(not.and(...))`). A filter that cannot be expressed (an unknown operator, an empty `or`, a `null` value inside `or`/`not`) throws `UnsupportedFilterError` instead of being dropped.

`getOne`, `update` and `delete` of a missing id reject with an error named `NotFound` (`isNotFound` of `@zodal/store` 0.3); `updateMany` / `deleteMany` skip missing ids. A row that row-level security hides is a missing one: PostgREST does not tell them apart. An id of the wrong form for its column (not a uuid, say) is a `Supabase error`. So is the empty text in a column that is not text, also as the only value of `in` or `notIn`.

An error of a table or of Storage carries the `status` and the `code` of the answer (`403` and `42501` for a policy, `409` and `23505` for a row that exists), so a refusal can be told from a failure, which has no status or a 5xx. Two differ from what the server sends: Storage answers a bad or expired token with 403, which is given as `401`, and a locked object or a database that is read-only for now has no status, since the same write may pass later.

### A row and its content are two writes

`createSupabaseBifurcatedProvider` writes to a table and to Storage, which share no transaction. When one of the two fails:

| Call | What is left |
|---|---|
| `create`, refused | nothing: what was uploaded is deleted again. Content of a row that is there after all is kept. |
| `create`, without an answer to an upload or to the insert | the content, since the row may still come, or another item's content be there. The error says that it may be left. So it does when a value that must be unique is taken and PostgreSQL does not name the column (it does not, under row-level security). |
| `update` | the row is written first, so one that is refused keeps its content. If the content then fails, the row's type and size of it are put back (unless another writer changed them since), the error says what was written, or that the content may be the new one when the upload had no answer, and the call can be repeated. |
| `updateMany` with a reference to content | nothing is written when any of the items refuses it |
| `setContent`, `update` of an id without an item | nothing: they reject with `NotFound` before any upload |
| `setContent` | as `update`: the row's type and size of the content are written first, where the row has these columns (`select` must not leave them out). With `ifAbsent` they are written last, and only if the content was stored. So where the row has them, a policy must let the user update it: otherwise the call rejects with the status 403, and with `ifAbsent` the content is stored all the same. |
| `delete`, `deleteMany` | the content is deleted first. An id without an item, or a row that cannot be read, keeps what is stored under it. If the row then fails, the error says that the content is gone. |

One case cannot be prevented from here: when a policy lets a user delete an item's objects but not its row, the content goes, the row stays, and the error says so. Give both the same policy.

`setContent(id, field, content, { ifAbsent: true })` leaves content that is there as it is; Storage decides, so two writers cannot both write.

**Ids.** Storage takes letters without accents, digits and `_ / ! - . * ' ( ) & $ @ = ; : + , ?` and the space in the name of an object, so content cannot be stored for an id with another character (`%`, `#`, `é`). Up to 0.2 the content of an id with a `?` was stored under what comes before it, and that of one with `%20` under a space: such content has to be moved.

An update cannot change the id of an item, since its content is stored under it: it rejects, and writes nothing. In a `uuid` column, content is stored under the id as PostgreSQL writes it (lower case, with hyphens), whichever way it is given. Whether the column is one is asked once, and only for an id in another form. Up to 0.2 the content was stored under the id as it was given to `create`: it is still found, replaced and deleted by a call that gives the id in that form. A write of the content by a call in any form moves it, when the row's `<field>_url` names it: the URL is written anew, and the old object is removed. For this `select` must not leave out `<field>_url` (the old object then stays), and a policy must let the user delete the object: otherwise the write is done, and the call rejects with the status 403. An object that a signed URL in the row names stays too.

### Content that cannot be read or deleted

For `createSupabaseStorageBlobProvider`, only Storage's "Object not found" means that nothing is stored for a field, and `getOne` then leaves the field out. Any other failure (a missing bucket, a 5xx, a lost connection) rejects, so nothing that writes only what is absent can replace content it could not read. `getOne` reads every content field: one that cannot be read rejects the call, for the other fields too. Its `getList` answers only whether an id is held (`{ field: idField, operator: 'eq' }`); any other filter is an error. An object that a row-level security policy hides reads as one that is not there: Storage does not tell them apart.

`delete` rejects when Storage refuses it, or leaves the object in place: Storage calls a delete that no policy allows a success, so what it did not report as removed is looked for with `info` (with an older client: read), which no cache answers. An object that a policy also hides from reading cannot be told from one that was never there: allow `select` on what a user may delete. `createSupabaseBifurcatedProvider` then keeps the item, so the call can be repeated; `deleteMany` deletes the others before it rejects. Behind `createBifurcatedProvider` of `@zodal/store` up to 0.2, `delete` and `update` pass over a failure of the content provider: the item goes, or is updated, and the content stays as it was. From 0.3 on they reject.

A reference to content (the `ContentRef` that items of a bifurcated provider hold) is never stored as content: `update` leaves the field as it is when the reference is the item's own, and rejects any other; `create` rejects every one.

## Use from a menu

Each provider is also exported as a descriptor (`@zodal/store` ≥ 0.2.2): name, runtime, options as a Zod schema and capabilities, so an app, a playground or an agent can list it and create it by name.

```typescript
import { createClient } from '@supabase/supabase-js';
import { createFromDescriptor, describedCapabilities, splitOptions } from '@zodal/store/descriptor';
import { descriptor, supabaseBifurcatedDescriptor, storageBlobDescriptor } from '@zodal/store-supabase';
// 'supabase', 'supabaseBifurcated', 'supabaseStorageBlob'

const options = { client: createClient(url, anonKey), table: 'projects', searchColumns: ['name'] };
describedCapabilities(descriptor, options).serverSearch; // true: search needs searchColumns
const provider = await createFromDescriptor(descriptor, options);
splitOptions(descriptor, options).data; // { table: 'projects', searchColumns: ['name'] }: the client is left out
```

`client` (which holds the project URL and key) is a live option: supplied in code, never shown, shared or exported, so no credential appears among the data options. `supabaseBifurcatedDescriptor` is marked `composite`; for a cross-backend split, give `storageBlobDescriptor` to `bifurcatedDescriptor` from `@zodal/store/descriptor`.

## How It Works

- **Filtering**: `FilterExpression` trees are translated to PostgREST query builder calls (`.eq()`, `.gte()`, `.ilike()`, etc.)
- **Search**: Builds an OR clause across `searchColumns` using `ilike`
- **Sorting**: Maps to `.order()` calls
- **Pagination**: Uses `.range(start, end)` with 1-based page numbers
- **Total count**: Uses `.select('*', { count: 'exact' })` for accurate totals

## License

MIT
