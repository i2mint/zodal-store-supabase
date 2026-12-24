/**
 * Supabase Bifurcated Provider: PostgreSQL metadata + Supabase Storage content.
 *
 * Uses the same Supabase client for both:
 *   - Metadata: PostgreSQL table (full server-side sort/filter/search/pagination)
 *   - Content: Supabase Storage bucket (S3-compatible object storage)
 *
 * Content objects are stored at: {bucket}/{prefix}{id}/{field}
 * Metadata table stores reference columns: {field}_url, {field}_size, {field}_mime
 *
 * The two share no transaction, so each write goes in the order that loses nothing, or says what it left:
 *   - `create` uploads, then inserts the row; when that is refused it deletes what it uploaded.
 *   - `update` writes the row first, since replaced content cannot be brought back.
 *   - `delete` reads the item, then deletes the content first: left behind, it would go to a later item with
 *     this id.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { DataProvider, GetListParams, GetListResult } from '@zodal/store';
import type { ProviderCapabilities } from '@zodal/store';
import { whereIn } from './filter-translator.js';
import { createSupabaseProvider } from './provider.js';
import { assertContent, bodyOf, contentToWrite, forEachId, hasForm, hasObject, inUrl, isMissingObject, objectPath, publicUrl, removeObjects, underOtherForm, uploadObject, uuidAsWritten, type StoredBody } from './storage-errors.js';
import { answered, isIdTaken, isRefused, tableError, withAnswer } from './supabase-error.js';

/** Content reference — matches @zodal/core ContentRef (available in >= 0.2.0). */
export interface ContentRef {
  readonly _tag: 'ContentRef';
  field: string;
  itemId: string;
  hash?: string;
  url?: string;
  mimeType?: string;
  size?: number;
}

/** How many ids one request names: they go in its URL, and a server caps the rows of an answer. */
const IDS_PER_REQUEST = 100;
const inChunks = (ids: string[]): string[][] =>
  Array.from({ length: Math.ceil(ids.length / IDS_PER_REQUEST) }, (_, i) => ids.slice(i * IDS_PER_REQUEST, (i + 1) * IDS_PER_REQUEST));


export interface SupabaseBifurcatedOptions {
  /** Supabase client instance. */
  client: SupabaseClient;
  /** Database table name for metadata. */
  table: string;
  /** Supabase Storage bucket name for content. */
  storageBucket: string;
  /** Storage path prefix. Default: ''. */
  storagePrefix?: string;
  /** Content field names. */
  contentFields: string[];
  /** ID field. Default: 'id'. */
  idField?: string;
  /** Columns for text search. Default: none. */
  searchColumns?: string[];
  /** Select expression for metadata columns. Default: '*'. */
  select?: string;
  /** Whether to include public URLs in ContentRef. Default: true. */
  includePublicUrl?: boolean;
}

/**
 * Create a bifurcated Supabase provider using PostgreSQL for metadata
 * and Supabase Storage for content.
 *
 * This is a convenience factory that wires up the most common Supabase
 * bifurcation pattern. For custom setups, use createBifurcatedProvider()
 * from @zodal/store directly.
 *
 * @example
 * ```typescript
 * const provider = createSupabaseBifurcatedProvider({
 *   client: supabase,
 *   table: 'documents',
 *   storageBucket: 'doc-content',
 *   contentFields: ['attachment'],
 * });
 * ```
 */
export function createSupabaseBifurcatedProvider<T extends Record<string, any>>(
  options: SupabaseBifurcatedOptions,
): DataProvider<T> {
  const {
    client, table, storageBucket, contentFields,
    includePublicUrl = true,
  } = options;
  const storagePrefix = options.storagePrefix ?? '';
  const idField = options.idField ?? 'id';
  const contentSet = new Set(contentFields);

  // Metadata provider: standard Supabase table provider
  const metaProvider = createSupabaseProvider<Record<string, any>>({
    client,
    table,
    idField,
    searchColumns: options.searchColumns,
    select: options.select,
  });

  // --- Storage helpers ---

  function storagePath(id: string, field: string): string {
    return objectPath(storagePrefix, id, field);
  }

  /** `storedAs`: the form of the id that the content is stored under, where that is not `id`. */
  function toContentRef(id: string, field: string, meta?: Record<string, any>, storedAs = id): ContentRef {
    const ref: ContentRef = { _tag: 'ContentRef', field, itemId: id };

    if (meta) {
      if (meta[`${field}_mime`]) ref.mimeType = meta[`${field}_mime`];
      if (meta[`${field}_size`] != null) ref.size = meta[`${field}_size`];
      if (meta[`${field}_url`]) ref.url = meta[`${field}_url`];
    }

    // Generate public URL if requested and not already set
    if (includePublicUrl && !ref.url) {
      const url = urlOf(storedAs, field);
      if (url) ref.url = url;
    }

    return ref;
  }

  const upload = (id: string, field: string, body: StoredBody, how?: { ifAbsent?: boolean }) =>
    uploadObject(client, storageBucket, storagePath(id, field), field, body, how);

  const urlOf = (id: string, field: string) => publicUrl(client, storageBucket, storagePath(id, field));

  /** The row's columns that describe the content. */
  const describing = (bodies: [field: string, body: StoredBody][]): Record<string, any> =>
    Object.fromEntries(bodies.flatMap(([field, { mime, size }]) => [[`${field}_mime`, mime], [`${field}_size`, size]]));

  async function downloadContent(id: string, field: string): Promise<Blob> {
    const { data, error } = await client.storage
      .from(storageBucket)
      .download(inUrl(storagePath(id, field)));

    if (error) throw withAnswer(new Error(`Storage download failed for ${field}: ${error.message}`, { cause: error }), error);
    return data;
  }

  /** Delete the content of an item, whichever way its id was written when it was stored. */
  async function deleteContent(forms: string[]): Promise<void> {
    await removeObjects(client, storageBucket, forms.flatMap((id) => contentFields.map((field) => storagePath(id, field))));
  }

  let uuidColumn: Promise<boolean> | undefined;

  /** Whether `idField` is a uuid column: that refuses this value, and names its type. Asked once. */
  const isUuidColumn = (): Promise<boolean> => (uuidColumn ??= (async () => {
    const { data, error, status } = await client.from(table).select(idField).eq(idField, 'not a uuid');
    if (!error) answered(data);
    else if (error.code !== '22P02') throw tableError(error, status);
    return !!error && /\buuid\b/.test(error.message);
  })().catch((error) => {
    uuidColumn = undefined;
    throw error;
  }));

  /** An id as the rows have it, which content is stored under: PostgreSQL writes a uuid in one way and reads it in several. */
  async function asWritten(id: string): Promise<string> {
    const uuid = uuidAsWritten(id);
    // In a column of text, the two are two ids.
    return uuid !== undefined && uuid !== id && (await isUuidColumn()) ? uuid : id;
  }

  /** An id as the rows have it, and the form it was given in when that is another: up to 0.2, content was stored under that. */
  async function readId(given: string): Promise<{ id: string; otherForms: string[] }> {
    const id = await asWritten(String(given));
    return { id, otherForms: id === String(given) ? [] : [String(given)] };
  }

  /** The same for several: the ids, each with the other forms it was given in. */
  async function readIds(given: string[]): Promise<Map<string, string[]>> {
    const forms = new Map<string, string[]>();
    for (const one of new Set(given.map(String))) {
      const { id, otherForms } = await readId(one);
      forms.set(id, [...(forms.get(id) ?? []), ...otherForms]);
    }
    return forms;
  }

  /** `data` without the id, which an update may repeat and not change: the content is stored under it. */
  async function withoutId(id: string, data: Record<string, any>): Promise<Record<string, any>> {
    const { [idField]: given, ...rest } = data;
    if (given === undefined || String(given) === id || (await asWritten(String(given))) === id) return rest;
    if (String((await metaProvider.getOne(id))[idField]) === String(given)) return rest; // as the server writes it
    throw new Error(`The id of item ${id} cannot be changed (to ${given}): its content is stored under it`);
  }

  /** The ids in the rows whose id is one of `ids`, as the server writes them, and how many there are: it may give fewer. */
  async function idsInTable(ids: string[]): Promise<{ rows: unknown[]; count: number }> {
    const { data, error, status, count } = await whereIn(client.from(table).select(idField, { count: 'exact' }), idField, ids);
    if (error) throw tableError(error, status);
    const rows = (answered(data) as unknown as Record<string, unknown>[]).map((row) => row[idField]);
    return { rows, count: count ?? rows.length };
  }

  const exists = async (id: string): Promise<boolean> => {
    const { data, error, status } = await client.from(table).select(idField).eq(idField, id);
    if (error) throw tableError(error, status);
    return (answered(data) as unknown[]).length > 0;
  };

  /** Those of `ids` that have an item, as they were given: content is stored under that. */
  async function existingIds(ids: string[]): Promise<string[]> {
    const found: string[] = [];
    const given = [...new Set(ids.map(String))];
    for (const asked of inChunks(given)) {
      const { rows, count } = await idsInTable(asked);
      // The server may write an id in another way (a uuid in lower case), and a big number is rounded here, to
      // what may be the id of another item. Then each is asked for by itself.
      const isAsGiven = count === rows.length && new Set(rows).size === rows.length
        && rows.every((id) => asked.includes(String(id)) && (typeof id !== 'number' || Number.isSafeInteger(id)));
      if (isAsGiven) found.push(...asked.filter((id) => rows.some((row) => String(row) === id)));
      else for (const id of asked) if (await exists(id)) found.push(id);
    }
    return given.filter((id) => found.includes(id));
  }

  /** The error of a write that was done in part: `message` says what, then why. */
  function inPart(message: string, cause: unknown): Error {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const { status, code } = (cause ?? {}) as { status?: unknown; code?: unknown };
    return Object.assign(new Error(`${message}: ${reason}`, { cause }), status === undefined ? {} : { status }, code === undefined ? {} : { code });
  }

  /**
   * Undo the uploads of a create that failed with `cause`: those that are `stored`. Nothing is deleted that this
   * create may not have written (another item's, whose row a policy hides), nor while its row may still come.
   * Resolves with the error to throw, which names what may be left. `isNew`: no item can have had this id.
   */
  async function takeBack(id: string, cause: unknown, { stored, unsure, isNew }: { stored: string[]; unsure: string[]; isNew: boolean }): Promise<unknown> {
    const maybeLeft = (fields: string[]) => inPart(`Item ${id} was not created, and content uploaded for it may be left (${fields.join(', ')})`, cause);
    if (stored.length === 0) return unsure.length > 0 ? maybeLeft(unsure) : cause;
    try {
      const isTaken = isNew ? false : isIdTaken(cause, { table, idField });
      if (isTaken || (await exists(id))) return cause; // another create made it, or only the answer to this one was lost
      if (isTaken === undefined) return maybeLeft(stored);
      await removeObjects(client, storageBucket, stored.map((field) => storagePath(id, field)));
      return unsure.length > 0 ? maybeLeft(unsure) : cause;
    } catch {
      return maybeLeft([...stored, ...unsure]);
    }
  }

  async function update(id: string, data: Record<string, any>, otherForms: string[]): Promise<T> {
    const { meta, content } = splitData(await withoutId(id, data));
    const bodies = contentToWrite(content, id).map(([field, value]): [string, StoredBody] => [field, bodyOf(value)]);
    return addContentRefs(await write(id, meta, bodies, { otherForms })) as T;
  }

  /** Those of `columns` that the row has, as far as it can be seen: a table need not describe its content. */
  const columnsOf = (row: Record<string, any>, columns: Record<string, any>): Record<string, any> =>
    Object.fromEntries(Object.entries(columns).filter(([column]) => column in row));

  /** When the URL in a row says that content is stored under another form of its id: that form, and the URL for `id`. */
  async function storedElsewhere(id: string, field: string, row: Record<string, any>): Promise<{ form: string; url: string } | undefined> {
    const found = underOtherForm(storageBucket, storagePath(id, field), id, row[`${field}_url`]);
    return found && (await isUuidColumn()) ? found : undefined;
  }

  /** Whether `select` leaves out the URL of a content field, so that it is not known what the row has there. */
  const isUrlUnseen = (field: string, row: Record<string, any>): boolean =>
    !(`${field}_url` in row) && !/^\s*(\*|$)/.test(options.select ?? '');

  /**
   * Whether the content is under `id` and no more under `form`: an item that was read before has the old URL. When
   * Storage does not say, it has not: the URL may be right.
   */
  const hasMoved = async (id: string, form: string, field: string): Promise<boolean> => {
    const isThere = (one: string) => hasObject(client, storageBucket, storagePath(one, field));
    return !(await isThere(form).catch(() => true)) && isThere(id).catch(() => false);
  };

  /**
   * What a write of `fields` does with content under another form of the id: `urls` are the row's new URLs, for the
   * content that is stored under `id` from now on, and `left` the old objects of a field, which no URL of the row names.
   */
  async function moveTo(
    id: string, fields: string[], { before, meta, otherForms }: { before: Record<string, any>; meta: Record<string, any>; otherForms: string[] },
  ): Promise<{ urls: Record<string, any>; left: Map<string, string[]> }> {
    const after = { ...before, ...meta };
    const urls: Record<string, any> = {};
    const left = new Map<string, string[]>();
    for (const field of contentFields) {
      const isWritten = fields.includes(field);
      if (!isWritten && !(`${field}_url` in meta)) continue;
      const [was, is] = [await storedElsewhere(id, field, before), await storedElsewhere(id, field, after)];
      if (is && (isWritten || (await hasMoved(id, is.form, field)))) urls[`${field}_url`] = is.url;
      if (!isWritten || isUrlUnseen(field, after)) continue;
      const url = { ...after, ...urls }[`${field}_url`];
      const forms = new Set([...otherForms, ...[was, is].flatMap((found) => found?.form ?? [])]);
      left.set(field, [...forms].filter((form) => !hasForm(url, form)));
    }
    return { urls, left };
  }

  /** Update a row that was just read. One that is still there is not a missing item to the caller. */
  const updateRead = (id: string, change: Record<string, any>): Promise<Record<string, any>> =>
    metaProvider.update(id, change).catch(async (error) => {
      if ((error as Error).name !== 'NotFound') throw error;
      await metaProvider.getOne(id);
      throw withAnswer(new Error(`The row of item ${id} can be read, but was not updated (does a policy allow the update?)`, { cause: error }), { status: 403 });
    });

  /**
   * Write a row and its content, and resolve with the row. `describe`: the columns to write for the content, given
   * the row as it was. Content stored under another form of the id, one of `otherForms` or that of the row's URL, is
   * replaced too.
   */
  async function write(
    id: string, meta: Record<string, any>, bodies: [field: string, body: StoredBody][],
    { otherForms, describe = (_before, columns) => columns }: {
      otherForms: string[];
      describe?: (before: Record<string, any>, columns: Record<string, any>) => Record<string, any>;
    },
  ): Promise<Record<string, any>> {
    const fields = bodies.map(([field]) => field);
    const read = fields.length > 0 ? await metaProvider.getOne(id) : undefined;
    const before = read ?? {};
    // The row first: it says whether there is such an item to give content to. In one request, since a policy
    // may let this one through and, by what it writes, not a second.
    const { urls, left } = await moveTo(id, fields, { before, meta, otherForms });
    const columns = { ...describe(before, describing(bodies)), ...urls };
    const change = { ...meta, ...columns };
    const save = read ? updateRead : metaProvider.update;
    const row = Object.keys(change).length > 0 ? await save(id, change) : read ?? await metaProvider.getOne(id);
    const written: string[] = [];
    const oldObjects = () => written.flatMap((field) => (left.get(field) ?? []).map((form) => storagePath(form, field)));
    const dropOld = () => removeObjects(client, storageBucket, oldObjects());
    try {
      for (const [field, body] of bodies) {
        await upload(id, field, body);
        written.push(field);
      }
    } catch (error) {
      // The row describes content that was not stored: what it said before is put back, unless another writer changed it since.
      const now = await metaProvider.getOne(id).catch(() => undefined);
      const notStored = fields.slice(written.length).flatMap((field) => ['mime', 'size', 'url'].map((name) => `${field}_${name}`));
      const ours = notStored.filter((column) => column in columns).filter((column) => !now || !(column in now) || now[column] === (row as Record<string, any>)[column]);
      const back = now ? ours.filter((column) => column in before) : []; // `select` may leave a column out
      const isPutBack = back.length === 0 || await metaProvider.update(id, Object.fromEntries(back.map((column) => [column, before[column]]))).then(() => true, () => false);
      const done = [...Object.keys(meta), ...written, ...ours.filter((column) => !isPutBack || !back.includes(column))];
      const unsure = isRefused(error) ? '' : `, and its ${bodies[written.length]![0]} may be the new one`;
      if (done.length === 0 && !unsure) throw error;
      const old = await dropOld().then(() => '', () => `, and old content may be left (${oldObjects().join(', ')})`);
      throw inPart(`Item ${id} was ${done.length > 0 ? `updated in part (written: ${done.join(', ')})` : 'not updated'}${unsure}${old}`, error);
    }
    await dropOld().catch((error) => { throw inPart(`Item ${id} was updated, but old content may be left (${oldObjects().join(', ')})`, error); });
    return row;
  }

  /** Delete the rows of items whose content is deleted. One that is gone already is no failure. */
  async function deleteRows(ids: string[]): Promise<void> {
    const inDoubt = (error: unknown) => inPart(`Any content of ${ids.join(', ')} was deleted, and it is not confirmed that the row was`, error);
    const notDeleted = (which: string[], error: unknown) => inPart(`Any content of ${which.join(', ')} was deleted, but not the row`, error);
    try {
      await metaProvider.deleteMany(ids);
    } catch (error) {
      throw isRefused(error) ? notDeleted(ids, error) : inDoubt(error);
    }
    // A delete that a policy does not allow is no error: it leaves the row.
    const kept = await existingIds(ids).catch((error) => { throw inDoubt(error); });
    if (kept.length > 0) throw notDeleted(kept, new Error('it is still there (does a policy allow the delete?)'));
  }

  // --- Field splitting ---

  function splitData(data: Record<string, any>): { meta: Record<string, any>; content: Record<string, any> } {
    const meta: Record<string, any> = {};
    const content: Record<string, any> = {};
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (contentSet.has(key)) {
        content[key] = value;
      } else {
        meta[key] = value;
      }
    }
    return { meta, content };
  }

  function addContentRefs(item: Record<string, any>): Record<string, any> {
    const result = { ...item };
    for (const field of contentFields) {
      result[field] = toContentRef(String(item[idField]), field, item);
    }
    return result;
  }

  // --- Provider ---

  return {
    async getList(params: GetListParams): Promise<GetListResult<T>> {
      const result = await metaProvider.getList(params);
      return {
        data: result.data.map(addContentRefs) as T[],
        total: result.total,
      };
    },

    async getOne(id: string): Promise<T> {
      const meta = await metaProvider.getOne(id);
      return addContentRefs(meta) as T;
    },

    async create(data: Partial<T>): Promise<T> {
      const given = (data as any)[idField];
      const id = given == null ? crypto.randomUUID() : await asWritten(String(given));
      const { meta, content } = splitData({ ...data, [idField]: id } as Record<string, any>);

      // A create with an existing id is refused by the table, but only after the
      // upload, which would overwrite that item's content: check first.
      if (given != null && Object.keys(content).length > 0 && (await exists(id))) {
        throw withAnswer(new Error(`Item already exists: ${id}`), { status: 409, code: '23505' });
      }

      const bodies = contentToWrite(content).map(([field, value]): [string, StoredBody] => [field, bodyOf(value)]);
      const columns = describing(bodies);
      const stored: string[] = [];
      const unsure: string[] = [];
      try {
        for (const [field, body] of bodies) {
          await upload(id, field, body).catch((error) => {
            if (!isRefused(error)) unsure.push(field);
            throw error;
          });
          stored.push(field);
          const url = urlOf(id, field);
          if (url) columns[`${field}_url`] = url;
        }
      } catch (error) {
        throw await takeBack(id, error, { stored, unsure, isNew: given == null });
      }
      try {
        // Create metadata with content reference columns
        return addContentRefs(await metaProvider.create({ ...meta, ...columns })) as T;
      } catch (error) {
        // Without an answer the row may still come, and would have no content.
        const undo = isRefused(error) ? { stored, unsure } : { stored: [], unsure: stored };
        throw await takeBack(id, error, { ...undo, isNew: given == null });
      }
    },

    async update(given: string, data: Partial<T>): Promise<T> {
      const { id, otherForms } = await readId(given);
      return update(id, data, otherForms);
    },

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      // Ids with no item are skipped (the DataProvider contract), and get no content uploaded.
      const forms = await readIds(ids);
      const existing = await existingIds([...forms.keys()]);
      // Before any is written: a reference that belongs to one of the items is refused for the others.
      const { content } = splitData(data);
      for (const id of existing) {
        contentToWrite(content, id);
        await withoutId(id, data); // so is another id
      }
      const updated = new Map<string, T>();
      const { failure } = await forEachId(existing, async (id) => void updated.set(id, await update(id, data, forms.get(id)!)));
      if (failure) throw failure.error;
      return existing.map((id) => updated.get(id)!);
    },

    async delete(given: string): Promise<void> {
      const { id, otherForms } = await readId(given);
      await metaProvider.getOne(id); // content under an id that has no item here may be another table's
      await deleteContent([id, ...otherForms]);
      await deleteRows([id]);
    },

    async deleteMany(ids: string[]): Promise<void> {
      // Ids with no item are skipped (the DataProvider contract), and what is stored under them is left.
      // An item whose content could not be deleted is kept; the others go with theirs.
      let failed: { error: unknown } | undefined;
      const forms = await readIds(ids);
      for (const some of inChunks(await existingIds([...forms.keys()]))) {
        const { done, failure } = await forEachId(some, (id) => deleteContent([id, ...forms.get(id)!]));
        failed ??= failure;
        if (done.length > 0) await deleteRows(done);
      }
      if (failed) throw failed.error;
    },

    getCapabilities(): ProviderCapabilities {
      const metaCaps = metaProvider.getCapabilities!();
      return {
        ...metaCaps,
        // This provider has no `upsert` method.
        canUpsert: false,
        ...({ bifurcated: true, contentFields, contentIfAbsent: 'atomic' } as any),
      };
    },

    async getContent(given: string, field: string): Promise<Blob> {
      if (!contentSet.has(field)) throw new Error(`'${field}' is not a content field`);
      const id = await asWritten(String(given));
      return downloadContent(id, field).catch(async (error) => {
        // Up to 0.2 it was stored under the id as it was given.
        if (id === String(given) || !(await isMissingObject((error as Error).cause))) throw error;
        return downloadContent(String(given), field);
      });
    },

    async setContent(given: string, field: string, content: unknown, init: { mimeType?: string; ifAbsent?: boolean } = {}): Promise<ContentRef> {
      if (!contentSet.has(field)) throw new Error(`'${field}' is not a content field`);
      assertContent(field, content);
      const { id, otherForms } = await readId(given);
      const body = bodyOf(content, init.mimeType);
      const columns = describing([[field, body]]);
      if (!init.ifAbsent) return toContentRef(id, field, { ...(await write(id, {}, [[field, body]], { otherForms, describe: columnsOf })), ...columns });
      const row = await metaProvider.getOne(id); // no content for an item that does not exist
      const elsewhere = await storedElsewhere(id, field, row);
      for (const form of new Set([...otherForms, ...(elsewhere ? [elsewhere.form] : [])])) if (await hasObject(client, storageBucket, storagePath(form, field))) return toContentRef(id, field, row, form);
      const url = elsewhere ? { [`${field}_url`]: elsewhere.url } : {}; // there is nothing where it points
      if (!(await upload(id, field, body, { ifAbsent: true }))) {
        if (elsewhere) await updateRead(id, url).catch(() => undefined); // the content is there: the next call can write the URL
        return toContentRef(id, field, { ...row, ...url });
      }
      // Only now: until Storage has decided, the row may describe what is there.
      const change = { ...columnsOf(row, columns), ...url };
      if (Object.keys(change).length > 0) {
        await updateRead(id, change).catch((error) => { throw inPart(`The ${field} of item ${id} was stored, but the row does not have its type and size, and a repeat will not write them`, error); });
      }
      return toContentRef(id, field, { ...row, ...columns, ...url });
    },
  } as DataProvider<T>;
}
