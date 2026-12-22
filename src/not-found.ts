/**
 * "No item has this id", as `isNotFound` of `@zodal/store` 0.3.0 reads it: by its name. The
 * `NotFound` class itself is not in the 0.2 versions this package accepts, so it is not imported.
 */
export function notFound(id: string): Error & { id: string } {
  return Object.assign(new Error(`Item not found: ${id}`), { name: 'NotFound', id });
}

/**
 * Did a single-row request (`.single()`) match no row? PostgREST answers `PGRST116` for no row and
 * for several alike, and says which in `details` ("The result contains 0 rows"; before v11,
 * "Results contain 0 rows, ..."): several rows with one id is a wrong `idField`, not a missing item.
 */
export function matchedNoRow(error: { code?: string; details?: string | null }): boolean {
  return error.code === 'PGRST116' && /contains? 0 rows/.test(error.details ?? '');
}
