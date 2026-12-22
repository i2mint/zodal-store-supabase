/**
 * What the two providers that keep content in Supabase Storage share: where an object goes, telling "no
 * such object" from a failure, a delete that reports its failure, and what is not content.
 *
 * Storage answers a missing object with "Object not found" (its code is `NoSuchKey`). A missing bucket
 * is a 404 too, and so is a wrong URL or a proxy's page: those are failures, not "nothing is stored".
 * An object that a row-level security policy hides also reads as "Object not found": Storage does not
 * tell the two apart.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { ContentRef } from './storage-provider.js';

/**
 * The path of a content field's object. An upload drops a slash at the start and doubled ones, and a
 * remove does not: written the same way for both, or a delete would find nothing.
 */
export const objectPath = (prefix: string, id: string, field: string): string =>
  `${prefix}${id}/${field}`.replace(/\/+/g, '/').replace(/^\//, '');

/** Whether a value is a reference to content (what an item read from a bifurcated provider holds). */
const isContentRef = (value: unknown): value is ContentRef =>
  typeof value === 'object' && value !== null && (value as { _tag?: unknown })._tag === 'ContentRef';

/** The content to write among `fields`: an item's reference to its own content leaves it as it is, any other is refused. */
export function contentToWrite(id: string, fields: Record<string, unknown>): [field: string, value: unknown][] {
  const written = Object.entries(fields).filter(([field, value]) => value !== undefined && !(isContentRef(value) && value.itemId === id && value.field === field));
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
 * Remove the objects of one item's folder; one that is not there is no failure. A refused remove rejects:
 * content left behind without a word would go to a later item with the same id. Storage does not call a
 * remove that a policy forbids an error: it answers with the objects it removed. So the others are
 * looked for, and one that is still there was refused.
 */
export async function removeObjects(client: SupabaseClient, bucket: string, folder: string, names: string[]): Promise<void> {
  if (names.length === 0) return;
  const from = client.storage.from(bucket);
  const pathOf = (name: string) => `${folder}/${name}`;
  const failed = (which: string[], why: string, cause?: unknown) =>
    new Error(`Storage delete failed for ${which.map(pathOf).join(', ')}: ${why}`, cause === undefined ? undefined : { cause });

  const { data, error } = await from.remove(names.map(pathOf));
  if (error) throw failed(names, error.message, error);
  const removed = new Set((data ?? []).map((object) => object.name));
  const others = names.filter((name) => !removed.has(pathOf(name)));
  if (others.length === 0) return;
  const { data: there, error: unread } = await from.list(folder, { limit: LIST_LIMIT });
  if (unread) throw failed(others, `not confirmed (${unread.message})`, unread);
  const left = others.filter((name) => there?.some((object) => object.name === name));
  if (left.length > 0) throw failed(left, 'still there (does a policy allow the delete?)');
}

/** An item's folder holds its content fields only. */
const LIST_LIMIT = 1000;
