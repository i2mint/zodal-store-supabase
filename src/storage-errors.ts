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

/** A URL without its query. */
const addressOf = (url: string): string => url.replace(/[?#].*$/s, '');

/** `path` as a public URL has it. */
const inPublicUrl = (path: string): string => encodeURI(path).replace(/[?#]/g, encodeURIComponent);

/** The public URL of an object. The client encodes it, but for the `?` and `#`. */
export function publicUrl(client: SupabaseClient, bucket: string, path: string): string | undefined {
  const url = client.storage.from(bucket).getPublicUrl(path).data?.publicUrl;
  if (!url || !/[?#]/.test(path)) return url || undefined;
  const written = encodeURI(path);
  return url.includes(written) ? url.replace(written, () => inPublicUrl(path)) : url;
}

/**
 * When `url`, on any host, is that of the object `path` of item `id` but for the form of the id, which is a uuid: that
 * form, and the URL with `id` in its place. A URL of Storage must name the bucket too. Not for a signed URL, which is
 * good for its own path only.
 */
export function underOtherForm(bucket: string, path: string, id: string, url: unknown): { form: string; url: string } | undefined {
  if (typeof url !== 'string' || uuidAsWritten(id) !== id || /[?&](token|[\w-]*signature)=/i.test(url)) return undefined;
  const address = addressOf(url);
  const own = `/${inPublicUrl(address.includes('/storage/v1/') ? `${bucket}/${path}` : path)}`;
  const [head, tail] = [own.slice(0, own.lastIndexOf(id)), own.slice(own.lastIndexOf(id) + id.length)];
  const start = address.lastIndexOf(head, address.length - tail.length - 32) + head.length;
  const written = address.slice(start, address.length - tail.length);
  const form = written.replace(/^%7b(.*)%7d$/i, '{$1}');
  if (!address.endsWith(head + written + tail) || form === id || uuidAsWritten(form) !== id) return undefined;
  return { form, url: address.slice(0, start) + id + tail + url.slice(address.length) };
}

/** Whether `url` names an object under this form of an id. */
export const hasForm = (url: unknown, form: string): boolean =>
  typeof url === 'string' && [form, encodeURIComponent(form)].some((written) => addressOf(url).includes(written));

/**
 * A uuid as PostgreSQL writes it, for any of the forms it reads (upper case, braces, a hyphen or none after each four
 * digits); `undefined` for another id.
 */
export function uuidAsWritten(id: string): string | undefined {
  const digits = id.replace(/^\{(.*)\}$/, '$1');
  if (!/^[0-9a-f]{4}(-?[0-9a-f]{4}){7}$/i.test(digits)) return undefined;
  return digits.replace(/-/g, '').toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

/** What is stored for a content value. */
export interface StoredBody {
  body: Blob | string;
  size: number;
  mime: string;
}

/** What is stored for `content`. `mimeType` overrides the type that the content has or is given. */
export function bodyOf(content: unknown, mimeType?: string): StoredBody {
  if (content instanceof Blob || content instanceof Uint8Array || content instanceof ArrayBuffer) {
    const mime = mimeType ?? ((content instanceof Blob && content.type) || 'application/octet-stream');
    // The client sends a Blob in a form, where only the Blob's own type counts.
    const body = content instanceof Blob && content.type === mime ? content : new Blob([content as BlobPart], { type: mime });
    return { body, size: body.size, mime };
  }
  const isText = typeof content === 'string';
  const body = isText ? content : JSON.stringify(content);
  return { body, size: new Blob([body]).size, mime: mimeType ?? (isText ? 'text/plain' : 'application/json') };
}

/**
 * Store the content of `field`. With `ifAbsent` an object that is there is left as it is; Storage decides, so
 * two writers cannot both write. Resolves with whether it was stored.
 */
export async function uploadObject(
  client: SupabaseClient, bucket: string, path: string, field: string, { body, mime }: StoredBody,
  { ifAbsent = false }: { ifAbsent?: boolean } = {},
): Promise<boolean> {
  const { error } = await client.storage.from(bucket).upload(inUrl(path), body, { contentType: mime, upsert: !ifAbsent });
  if (error && ifAbsent && saysAlreadyThere(error)) return false;
  if (error) throw withAnswer(new Error(`Storage upload failed for ${field}: ${error.message}`, { cause: error }), error);
  return true;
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

/** Ask for an object without its content. An older client has no `info`: there the object is read. */
function lookFor(client: SupabaseClient, bucket: string, path: string) {
  const from = client.storage.from(bucket);
  return typeof from.info === 'function' ? from.info(inUrl(path)) : from.download(inUrl(path), {}, { cache: 'no-store' });
}

/** Whether there is an object. Rejects when Storage does not say. */
export async function hasObject(client: SupabaseClient, bucket: string, path: string): Promise<boolean> {
  const { error } = await lookFor(client, bucket, path);
  if (!error) return true;
  if (await isMissingObject(error)) return false;
  throw withAnswer(new Error(`Storage did not say whether there is ${path}: ${error.message}`, { cause: error }), error);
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
  const { data, error } = await from.remove(paths);
  if (error) throw failed(paths.join(', '), error.message, error);
  const removed = new Set((data ?? []).map((object) => object.name));
  for (const path of paths) {
    if (removed.has(path)) continue;
    const { error: unread } = await lookFor(client, bucket, path);
    if (!unread) throw withAnswer(failed(path, 'it is still there (does a policy allow the delete?)'), { status: 403 });
    if (!(await isMissingObject(unread))) throw failed(path, `not confirmed (${unread.message})`, unread);
  }
}
