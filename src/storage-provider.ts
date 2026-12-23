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
 *   - `create` uploads, then inserts the row; when that fails it deletes what it uploaded.
 *   - `update` writes the row's own fields first, since replaced content cannot be brought back.
 *   - `delete` reads the item, then deletes the content first: left behind, it would go to a later item with
 *     this id.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { DataProvider, GetListParams, GetListResult } from '@zodal/store';
import type { ProviderCapabilities } from '@zodal/store';
import { createSupabaseProvider } from './provider.js';
import { assertContent, contentToWrite, forEachId, inUrl, objectPath, publicUrl, removeObjects, uploadObject, type UploadOptions } from './storage-errors.js';
import { isDuplicate, withAnswer } from './supabase-error.js';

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

/** How many ids one request asks about: they go in its URL, and a server caps the rows of an answer. */
const IDS_PER_REQUEST = 100;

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

  const upload = (id: string, field: string, content: unknown, how?: UploadOptions) =>
    uploadObject(client, storageBucket, storagePath(id, field), field, content, how);

  /** Upload content. Resolves with the row's columns that describe it. */
  async function uploadContent(id: string, field: string, content: unknown): Promise<Record<string, any>> {
    const info = await upload(id, field, content);
    return { ...(info?.mime ? { [`${field}_mime`]: info.mime } : {}), ...(info?.size ? { [`${field}_size`]: info.size } : {}) };
  }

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

  /** Those of `ids` that have an item, as strings. */
  async function existingIds(ids: string[]): Promise<string[]> {
    const asked = [...new Set(ids.map(String))];
    const found: string[] = [];
    for (let i = 0; i < asked.length; i += IDS_PER_REQUEST) {
      const value = asked.slice(i, i + IDS_PER_REQUEST);
      const { data } = await metaProvider.getList({ filter: { field: idField, operator: 'in', value }, pagination: { page: 1, pageSize: value.length } });
      found.push(...data.map((item) => String(item[idField])));
    }
    return found;
  }

  const exists = async (id: string): Promise<boolean> => (await existingIds([id])).length > 0;

  /** The error of a write that was done in part: `message` says what, then why. */
  function inPart(message: string, cause: unknown): Error {
    const reason = cause instanceof Error ? cause.message : String(cause);
    return withAnswer(new Error(`${message}: ${reason}`, { cause }), cause);
  }

  /** Undo the uploads of a create that failed with `cause`. Resolves with the error to throw. */
  async function takeBack(id: string, fields: string[], cause: unknown): Promise<unknown> {
    try {
      // Content of a row that is there after all is kept: another create made it, or only the answer to this one was lost.
      if (!isDuplicate(cause) && !(await exists(id))) await removeObjects(client, storageBucket, fields.map((field) => storagePath(id, field)));
      return cause;
    } catch {
      return inPart(`Item ${id} was not created, and content uploaded for it may be left (${fields.join(', ')})`, cause);
    }
  }

  async function update(id: string, data: Record<string, any>): Promise<T> {
    const { meta, content } = splitData(data);
    const toWrite = contentToWrite(content, id);
    // The row first, or a read of it: it says whether there is such an item to give content to.
    const own = Object.keys(meta);
    let row = own.length > 0 ? await metaProvider.update(id, meta) : await metaProvider.getOne(id);
    if (toWrite.length === 0) return addContentRefs(row) as T;

    const written: string[] = [];
    try {
      const refMeta: Record<string, any> = {};
      for (const [field, value] of toWrite) {
        Object.assign(refMeta, await uploadContent(id, field, value));
        written.push(field);
      }
      row = await metaProvider.update(id, refMeta);
    } catch (error) {
      const done = [...own, ...written];
      throw done.length > 0 ? inPart(`Item ${id} was updated in part (written: ${done.join(', ')})`, error) : error;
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
        throw new Error(`Item already exists: ${id}`);
      }

      // Upload content first (to get size/mime for metadata)
      const toWrite = contentToWrite(content);
      const refMeta: Record<string, any> = {};
      const tried: string[] = [];
      try {
        for (const [field, value] of toWrite) {
          tried.push(field);
          Object.assign(refMeta, await uploadContent(id, field, value));
          const url = publicUrl(client, storageBucket, storagePath(id, field));
          if (url) refMeta[`${field}_url`] = url;
        }
        // Create metadata with content reference columns
        return addContentRefs(await metaProvider.create({ ...meta, ...refMeta })) as T;
      } catch (error) {
        throw tried.length > 0 ? await takeBack(id, tried, error) : error;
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
      const { done, failure } = await forEachId(await existingIds(ids), deleteContent);
      if (done.length > 0) {
        const notDeleted = (which: string[], error: unknown) => inPart(`Items ${which.join(', ')} were not deleted, but any content they had was`, error);
        await metaProvider.deleteMany(done).catch((error) => { throw notDeleted(done, error); });
        const kept = await existingIds(done);
        if (kept.length > 0) throw notDeleted(kept, new Error(NOT_ALLOWED));
      }
      if (failure) throw failure.error;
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

    async setContent(id: string, field: string, content: unknown, init: UploadOptions = {}): Promise<ContentRef> {
      if (!contentSet.has(field)) throw new Error(`'${field}' is not a content field`);
      assertContent(field, content);
      const row = await metaProvider.getOne(id); // no content for an item that does not exist
      const stored = await upload(id, field, content, { mimeType: init.mimeType, ifAbsent: init.ifAbsent });
      return stored ? toContentRef(id, field) : toContentRef(id, field, row);
    },
  } as DataProvider<T>;
}
