/**
 * What the two providers that keep content in Supabase Storage share: telling "no such object" from a
 * failure, and a delete that reports its failure.
 *
 * Storage answers a missing object with "Object not found" (its code is `NoSuchKey`). A missing bucket
 * is a 404 too, and so is a wrong URL or a proxy's page: those are failures, not "nothing is stored".
 * An object that a row-level security policy hides also reads as "Object not found": Storage does not
 * tell the two apart.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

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
 * Remove objects; a path that holds none is no failure to Storage. A refused remove rejects: content
 * left behind without a word would go to a later item with the same id.
 */
export async function removeObjects(client: SupabaseClient, bucket: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  const { error } = await client.storage.from(bucket).remove(paths);
  if (error) throw new Error(`Storage delete failed for ${paths.join(', ')}: ${error.message}`, { cause: error });
}
