/**
 * What the two providers that keep content in Supabase Storage share: where an object goes, its upload,
 * telling "no such object" from a failure, a delete that reports its failure, and what is not content.
 *
 * Storage answers a missing object with "Object not found" (its code is `NoSuchKey`). A missing bucket
 * is a 404 too, and so is a wrong URL or a proxy's page: those are failures, not "nothing is stored".
 * An object that a row-level security policy hides also reads as "Object not found": Storage does not
 * tell the two apart.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { withAnswer } from './supabase-error.js';
import type { ContentRef } from './storage-provider.js';

/**
 * The path of a content field's object. An upload drops a slash at the start and doubled ones, and a
 * remove does not: written the same way for both, or a delete would find nothing.
 */
export const objectPath = (prefix: string, id: string, field: string): string =>
  `${prefix}${id}/${field}`.replace(/\/+/g, '/').replace(/^\//, '');

/**
 * `path` as the client's calls that put it in a URL need it (all but `remove`, which sends it as JSON): they
 * put it there as it is, so `a%20b` would be stored as `a b`, and `a?b/body` as `a`.
 */
export const inUrl = (path: string): string => path.replace(/[%?#\\\t\n\r]/g, encodeURIComponent);

/** The public URL of an object. The client encodes it, but for the `?` and `#`. */
export function publicUrl(client: SupabaseClient, bucket: string, path: string): string | undefined {
  const url = client.storage.from(bucket).getPublicUrl(path).data?.publicUrl;
  if (!url || !/[?#]/.test(path)) return url || undefined;
  const written = encodeURI(path);
  return url.includes(written) ? url.replace(written, () => written.replace(/[?#]/g, encodeURIComponent)) : url;
}

export interface UploadOptions {
  /** Overrides the MIME type the content has or is given. */
  mimeType?: string;
  /** Leave an object that is there as it is. Storage decides, so two writers cannot both write. */
  ifAbsent?: boolean;
}

/** Store the content of `field`. Resolves with its size and type, or `null` when `ifAbsent` found an object there. */
export async function uploadObject(
  client: SupabaseClient, bucket: string, path: string, field: string, content: unknown,
  { mimeType, ifAbsent = false }: UploadOptions = {},
): Promise<{ size: number; mime: string } | null> {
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
  contentType = mimeType ?? contentType;

  const { error } = await client.storage.from(bucket).upload(inUrl(path), body, { contentType, upsert: !ifAbsent });
  if (error && ifAbsent && saysAlreadyThere(error)) return null;
  if (error) throw withAnswer(new Error(`Storage upload failed for ${field}: ${error.message}`, { cause: error }), error);
  return { size: typeof body === 'string' ? body.length : body.size, mime: contentType };
}

/** Whether a value is a reference to content (what an item read from a bifurcated provider holds). */
const isContentRef = (value: unknown): value is ContentRef =>
  typeof value === 'object' && value !== null && (value as { _tag?: unknown })._tag === 'ContentRef';

/**
 * The content to write among `fields`: a reference to the item's own content leaves it as it is, any other
 * is refused. `id`: none for a new item, which has no content yet.
 */
export function contentToWrite(fields: Record<string, unknown>, id?: string): [field: string, value: unknown][] {
  const isOwn = (field: string, value: unknown) => id !== undefined && isContentRef(value) && String(value.itemId) === String(id) && value.field === field;
  const written = Object.entries(fields).filter(([field, value]) => value !== undefined && !isOwn(field, value));
  for (const [field, value] of written) assertContent(field, value);
  return written;
}

/** Stored as it is, a reference would replace the content it stands for. */
export function assertContent(field: string, value: unknown): void {
  if (isContentRef(value)) throw new Error(`'${field}' is a reference to the content of ${value.itemId}, not content`);
}

/** Wait for all, also when one fails (one still under way could remove what the caller stores next): the ids done, and the first failure. */
export async function forEachId(ids: string[], act: (id: string) => Promise<void>): Promise<{ done: string[]; failure?: { error: unknown } }> {
  const results = await Promise.allSettled(ids.map(act));
  const failed = results.find((result) => result.status === 'rejected');
  return {
    done: ids.filter((_, i) => results[i]!.status === 'fulfilled'),
    ...(failed ? { failure: { error: failed.reason } } : {}),
  };
}

/** The part of a Storage error read here; older clients leave the server's answer in `originalError`. */
interface StorageErrorLike {
  message?: unknown;
  statusCode?: unknown;
  code?: unknown;
  originalError?: unknown;
}

const saysNoSuchObject = (answer: StorageErrorLike | null | undefined): boolean =>
  answer?.message === 'Object not found' || answer?.statusCode === 'NoSuchKey' || answer?.code === 'NoSuchKey';

const saysAlreadyThere = (answer: StorageErrorLike): boolean =>
  answer.message === 'The resource already exists' || ['409', 'Duplicate', 'ResourceAlreadyExists', 'KeyAlreadyExists'].includes(String(answer.statusCode ?? answer.code));

/** Did a download fail because the object is not there? */
export async function isMissingObject(error: unknown): Promise<boolean> {
  const found = error as StorageErrorLike | null | undefined;
  if (saysNoSuchObject(found)) return true;
  // Older versions of @supabase/storage-js do not read the answer to a failed download.
  const response = found?.originalError as Partial<Response> | null | undefined;
  if (typeof response?.json !== 'function' || response.bodyUsed) return false;
  try {
    return saysNoSuchObject((await response.json()) as StorageErrorLike);
  } catch {
    return false;
  }
}

/**
 * Remove objects; one that is not there is no failure. A refused remove rejects: content left behind
 * without a word would go to a later item with the same id. Storage does not call a remove that no policy
 * allows an error: it answers with the objects it removed. So the others are looked for, by `info`: a browser
 * or a CDN may still have the URL that `getContent` read.
 */
export async function removeObjects(client: SupabaseClient, bucket: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  const from = client.storage.from(bucket);
  const failed = (path: string, why: string, cause?: unknown) =>
    withAnswer(new Error(`Storage delete failed for ${path}: ${why}`, cause === undefined ? undefined : { cause }), cause);
  // An older client has no `info`: there the object is read.
  const look = (path: string) => (typeof from.info === 'function' ? from.info(inUrl(path)) : from.download(inUrl(path), {}, { cache: 'no-store' }));

  const { data, error } = await from.remove(paths);
  if (error) throw failed(paths.join(', '), error.message, error);
  const removed = new Set((data ?? []).map((object) => object.name));
  for (const path of paths) {
    if (removed.has(path)) continue;
    const { error: unread } = await look(path);
    if (!unread) throw failed(path, 'it is still there (does a policy allow the delete?)');
    if (!(await isMissingObject(unread))) throw failed(path, `not confirmed (${unread.message})`, unread);
  }
}
