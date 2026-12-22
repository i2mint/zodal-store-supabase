/**
 * Supabase Storage Blob Provider: Pure content-only storage for cross-backend bifurcation.
 *
 * Stores each content field as a Supabase Storage object at:
 *   {bucket}/{prefix}{id}/{field}
 *
 * Designed to be used as the `contentProvider` argument to
 * `createBifurcatedProvider()` from @zodal/store, paired with any
 * metadata provider (Supabase PostgreSQL, in-memory, etc.).
 *
 * @example
 * ```typescript
 * import { createBifurcatedProvider } from '@zodal/store';
 * import { createSupabaseProvider, createSupabaseStorageBlobProvider } from '@zodal/store-supabase';
 *
 * const provider = createBifurcatedProvider({
 *   metadataProvider: createSupabaseProvider({ client: supabase, table: 'docs' }),
 *   contentProvider: createSupabaseStorageBlobProvider({
 *     client: supabase,
 *     bucket: 'doc-content',
 *     contentFields: ['attachment'],
 *   }),
 *   contentFields: ['attachment'],
 * });
 * ```
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { DataProvider, GetListParams, GetListResult } from '@zodal/store';
import type { ProviderCapabilities } from '@zodal/store';
import { contentToWrite, forEachId, isMissingObject, objectPath, removeObjects } from './storage-errors.js';

export interface SupabaseStorageBlobOptions {
  /** Supabase client instance. */
  client: SupabaseClient;
  /** Supabase Storage bucket name. */
  bucket: string;
  /** Storage path prefix. Default: ''. */
  prefix?: string;
  /** Content field names this provider manages. */
  contentFields: string[];
  /** Field used as unique identifier. Default: 'id'. */
  idField?: string;
}

export function createSupabaseStorageBlobProvider<T extends Record<string, any>>(
  options: SupabaseStorageBlobOptions,
): DataProvider<T> {
  const { client, bucket, contentFields } = options;
  const prefix = options.prefix ?? '';
  const idField = options.idField ?? 'id';
  const contentSet = new Set(contentFields);

  function blobPath(id: string, field: string): string {
    return objectPath(prefix, id, field);
  }

  async function writeContent(id: string, data: Record<string, unknown>): Promise<void> {
    const fields = Object.fromEntries(Object.entries(data).filter(([key]) => contentSet.has(key)));
    for (const [field, value] of contentToWrite(id, fields)) await putBlob(id, field, value);
  }

  async function putBlob(id: string, field: string, content: unknown): Promise<void> {
    let body: Blob | string;
    let contentType = 'application/octet-stream';

    if (content instanceof Blob) {
      body = content;
      contentType = content.type || contentType;
    } else if (typeof content === 'string') {
      body = content;
      contentType = 'text/plain';
    } else if (content instanceof Uint8Array || content instanceof ArrayBuffer) {
      body = new Blob([content as BlobPart]);
    } else {
      body = JSON.stringify(content);
      contentType = 'application/json';
    }

    const { error } = await client.storage.from(bucket).upload(
      blobPath(id, field),
      body,
      { contentType, upsert: true },
    );

    if (error) throw new Error(`Storage upload failed for ${field}: ${error.message}`);
  }

  /** The stored content of a field; `undefined` when there is none. */
  async function getBlob(id: string, field: string): Promise<Blob | undefined> {
    const { data, error } = await client.storage
      .from(bucket)
      .download(blobPath(id, field));

    if (!error) return data;
    if (await isMissingObject(error)) return undefined;
    throw new Error(`Storage download failed for ${field}: ${error.message}`, { cause: error });
  }

  /**
   * Item `id`'s stored fields. Only "no such object" leaves a field out. Any other failure is thrown:
   * read as "no content", it would let a caller that writes only what is absent replace the content.
   */
  async function readItem(id: string): Promise<Record<string, any>> {
    const result: Record<string, any> = { [idField]: id };
    for (const field of contentFields) {
      const blob = await getBlob(id, field);
      if (blob !== undefined) result[field] = blob;
    }
    return result;
  }

  /**
   * The id a list call asks about, or `undefined` for a call without a filter. The bifurcated provider of
   * `@zodal/store` 0.2 asks "do you hold this id?" when `getOne` fails, and takes a total of 0 for "no
   * content", which `ifAbsent` then replaces. So a filter that cannot be answered here (another `idField`
   * than this provider's, for one) is an error, never a 0.
   */
  function askedId(params?: GetListParams): string | undefined {
    const filter = params?.filter as { field?: unknown; operator?: unknown; value?: unknown } | undefined;
    if (filter == null) return undefined;
    if (filter.field === idField && filter.operator === 'eq' && filter.value != null) return String(filter.value);
    throw new Error(`createSupabaseStorageBlobProvider.getList answers no filter but { field: '${idField}', operator: 'eq' }: it holds content only`);
  }

  return {
    async getList(params?: GetListParams): Promise<GetListResult<T>> {
      // Content-only provider: the metadata provider handles listing. This one says only whether it holds an id.
      const id = askedId(params);
      if (id === undefined) return { data: [], total: 0 };
      const isHeld = Object.keys(await readItem(id)).some((key) => contentSet.has(key));
      return isHeld ? { data: [{ [idField]: id } as T], total: 1 } : { data: [], total: 0 };
    },

    async getOne(id: string): Promise<T> {
      return (await readItem(id)) as T;
    },

    async create(data: Partial<T>): Promise<T> {
      const id = String((data as any)[idField]);
      await writeContent(id, data as Record<string, unknown>);
      return { [idField]: id } as T;
    },

    async update(id: string, data: Partial<T>): Promise<T> {
      await writeContent(id, data as Record<string, unknown>);
      return { [idField]: id } as T;
    },

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      return Promise.all(ids.map(id => this.update(id, data)));
    },

    async delete(id: string): Promise<void> {
      await removeObjects(client, bucket, blobPath(id, '').replace(/\/$/, ''), contentFields);
    },

    async deleteMany(ids: string[]): Promise<void> {
      const { failure } = await forEachId(ids, (id) => this.delete(id));
      if (failure) throw failure.error;
    },

    getCapabilities(): ProviderCapabilities {
      return {
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canBulkUpdate: true,
        canBulkDelete: true,
        canUpsert: false,
        serverSort: false,
        serverFilter: false,
        serverSearch: false,
        serverPagination: false,
      };
    },
  };
}
