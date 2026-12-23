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
import { createSupabaseProvider } from './provider.js';
import { assertContent, bodyOf, contentToWrite, forEachId, inUrl, objectPath, publicUrl, removeObjects, uploadObject, type StoredBody } from './storage-errors.js';
import { isIdTaken, isRefused, tableError, withAnswer } from './supabase-error.js';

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

const NOT_ALLOWED = 'the row is still there (does a policy allow the delete?)';
const isGone = (error: unknown): boolean => (error as Error | null)?.name === 'NotFound';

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

  function toContentRef(id: string, field: string, meta?: Record<string, any>): ContentRef {
    const ref: ContentRef = { _tag: 'ContentRef', field, itemId: id };

    if (meta) {
      if (meta[`${field}_mime`]) ref.mimeType = meta[`${field}_mime`];
      if (meta[`${field}_size`]) ref.size = meta[`${field}_size`];
      if (meta[`${field}_url`]) ref.url = meta[`${field}_url`];
    }

    // Generate public URL if requested and not already set
    if (includePublicUrl && !ref.url) {
      const url = publicUrl(client, storageBucket, storagePath(id, field));
      if (url) ref.url = url;
    }

    return ref;
  }

  const upload = (id: string, field: string, body: StoredBody, how?: { ifAbsent?: boolean }) =>
    uploadObject(client, storageBucket, storagePath(id, field), field, body, how);

  /** The row's columns that describe the content. */
  const describing = (bodies: [field: string, body: StoredBody][]): Record<string, any> =>
    Object.fromEntries(bodies.flatMap(([field, { mime, size }]) => [[`${field}_mime`, mime], ...(size ? [[`${field}_size`, size]] : [])]));

  async function downloadContent(id: string, field: string): Promise<Blob> {
    const { data, error } = await client.storage
      .from(storageBucket)
      .download(inUrl(storagePath(id, field)));

    if (error) throw withAnswer(new Error(`Storage download failed for ${field}: ${error.message}`, { cause: error }), error);
    return data;
  }

  async function deleteContent(id: string): Promise<void> {
    await removeObjects(client, storageBucket, contentFields.map((field) => storagePath(id, field)));
  }

  /** The ids in the rows whose id is one of `ids`, as the server writes them. */
  async function idsInTable(ids: string[]): Promise<unknown[]> {
    const { data, error, status } = await client.from(table).select(idField).in(idField, ids);
    if (error) throw tableError(error, status);
    return ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => row[idField]);
  }

  const exists = async (id: string): Promise<boolean> => (await idsInTable([id])).length > 0;

  /** Those of `ids` that have an item, as they were given: content is stored under that. */
  async function existingIds(ids: string[]): Promise<string[]> {
    const found: string[] = [];
    for (const asked of inChunks([...new Set(ids.map(String))])) {
      const rows = await idsInTable(asked);
      // The server may write an id in another way (a uuid in lower case), and a big number is rounded here, to
      // what may be the id of another item. Then each is asked for by itself.
      const isAsGiven = new Set(rows).size === rows.length
        && rows.every((id) => asked.includes(String(id)) && (typeof id !== 'number' || Number.isSafeInteger(id)));
      if (isAsGiven) found.push(...asked.filter((id) => rows.some((row) => String(row) === id)));
      else for (const id of asked) if (await exists(id)) found.push(id);
    }
    return found;
  }

  /** The error of a write that was done in part: `message` says what, then why. */
  function inPart(message: string, cause: unknown): Error {
    const reason = cause instanceof Error ? cause.message : String(cause);
    return withAnswer(new Error(`${message}: ${reason}`, { cause }), cause);
  }

  /**
   * Undo the uploads of a create that failed with `cause`; `isNew` when no item can have had its id. Content is
   * deleted only when no row can go with it. Resolves with the error to throw.
   */
  async function takeBack(id: string, fields: string[], cause: unknown, { isNew, isInserted }: { isNew: boolean; isInserted: boolean }): Promise<unknown> {
    const maybeLeft = () => inPart(`Item ${id} was not created, and content uploaded for it may be left (${fields.join(', ')})`, cause);
    try {
      const isTaken = isNew ? false : isIdTaken(cause, { table, idField });
      if (isTaken || (await exists(id))) return cause; // another create made it, or only the answer to this one was lost
      // No answer to the insert: the row may still come, and would have no content.
      if (isTaken === undefined || (isInserted && !isRefused(cause))) return maybeLeft();
      await removeObjects(client, storageBucket, fields.map((field) => storagePath(id, field)));
      return cause;
    } catch {
      return maybeLeft();
    }
  }

  async function update(id: string, data: Record<string, any>): Promise<T> {
    const { meta, content } = splitData(data);
    const bodies = contentToWrite(content, id).map(([field, value]): [string, StoredBody] => [field, bodyOf(value)]);
    // The row first: it says whether there is such an item to give content to. In one request, since a policy
    // may let this one through and, by what it writes, not a second.
    const change = { ...meta, ...describing(bodies) };
    const row = Object.keys(change).length > 0 ? await metaProvider.update(id, change) : await metaProvider.getOne(id);
    const written: string[] = [];
    try {
      for (const [field, body] of bodies) {
        await upload(id, field, body);
        written.push(field);
      }
    } catch (error) {
      throw inPart(`Item ${id} was updated in part (its row${written.map((field) => `, ${field}`).join('')})`, error);
    }
    return addContentRefs(row) as T;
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
      const id = String(given ?? crypto.randomUUID());
      const { meta, content } = splitData({ ...data, [idField]: id } as Record<string, any>);

      // A create with an existing id is refused by the table, but only after the
      // upload, which would overwrite that item's content: check first.
      if (given != null && Object.keys(content).length > 0 && (await exists(id))) {
        throw withAnswer(new Error(`Item already exists: ${id}`), { status: 409, code: '23505' });
      }

      const bodies = contentToWrite(content).map(([field, value]): [string, StoredBody] => [field, bodyOf(value)]);
      const columns = describing(bodies);
      const uploaded: string[] = [];
      let isInserted = false;
      try {
        for (const [field, body] of bodies) {
          await upload(id, field, body).catch((error) => {
            if (!isRefused(error)) uploaded.push(field); // it may have been stored
            throw error;
          });
          uploaded.push(field);
          const url = publicUrl(client, storageBucket, storagePath(id, field));
          if (url) columns[`${field}_url`] = url;
        }
        isInserted = true;
        // Create metadata with content reference columns
        return addContentRefs(await metaProvider.create({ ...meta, ...columns })) as T;
      } catch (error) {
        throw uploaded.length > 0 ? await takeBack(id, uploaded, error, { isNew: given == null, isInserted }) : error;
      }
    },

    update,

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      // Ids with no item are skipped (the DataProvider contract), and get no content uploaded.
      const existing = await existingIds(ids);
      // Before any is written: a reference that belongs to one of the items is refused for the others.
      const { content } = splitData(data);
      for (const id of existing) contentToWrite(content, id);
      const updated = new Map<string, T>();
      const { failure } = await forEachId(existing, async (id) => void updated.set(id, await update(id, data)));
      if (failure) throw failure.error;
      return existing.map((id) => updated.get(id)!);
    },

    async delete(id: string): Promise<void> {
      await metaProvider.getOne(id); // content under an id that has no item here may be another table's
      await deleteContent(id);
      try {
        await metaProvider.delete(id);
      } catch (error) {
        // "No such row" is also what a policy that keeps the row answers.
        if (isGone(error) && !(await exists(id))) throw error;
        throw inPart(`Item ${id} was not deleted, but any content it had was`, isGone(error) ? new Error(NOT_ALLOWED) : error);
      }
    },

    async deleteMany(ids: string[]): Promise<void> {
      // Ids with no item are skipped (the DataProvider contract), and what is stored under them is left.
      // An item whose content could not be deleted is kept; the others go with theirs.
      let failed: { error: unknown } | undefined;
      for (const some of inChunks(await existingIds(ids))) {
        const { done, failure } = await forEachId(some, deleteContent);
        failed ??= failure;
        if (done.length === 0) continue;
        const items = `Items ${done.join(', ')}`;
        const notConfirmed = (error: unknown) => inPart(`${items}: any content they had was deleted, and it is not confirmed that they were`, error);
        await metaProvider.deleteMany(done).catch((error) => {
          throw isRefused(error) ? inPart(`${items} were not deleted, but any content they had was`, error) : notConfirmed(error);
        });
        const kept = await existingIds(done).catch((error) => { throw notConfirmed(error); });
        if (kept.length > 0) throw inPart(`Items ${kept.join(', ')} were not deleted, but any content they had was`, new Error(NOT_ALLOWED));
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

    async getContent(id: string, field: string): Promise<Blob> {
      if (!contentSet.has(field)) throw new Error(`'${field}' is not a content field`);
      return downloadContent(id, field);
    },

    async setContent(id: string, field: string, content: unknown, init: { mimeType?: string; ifAbsent?: boolean } = {}): Promise<ContentRef> {
      if (!contentSet.has(field)) throw new Error(`'${field}' is not a content field`);
      assertContent(field, content);
      const row = await metaProvider.getOne(id); // no content for an item that does not exist
      const isStored = await upload(id, field, bodyOf(content, init.mimeType), { ifAbsent: init.ifAbsent });
      return toContentRef(id, field, isStored ? undefined : row);
    },
  } as DataProvider<T>;
}
