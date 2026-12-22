/**
 * Supabase DataProvider for zodal.
 *
 * Leverages PostgREST for server-side sort, filter, search, and pagination.
 * The most capable adapter in the zodal ecosystem.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { DataProvider, GetListParams, GetListResult, ProviderCapabilities } from '@zodal/store';
import { applyFilter, searchClause } from './filter-translator.js';
import { matchedNoRow, notFound } from './not-found.js';
import { tableCapabilities } from './capabilities.js';

export interface SupabaseProviderOptions {
  /** Supabase client instance. */
  client: SupabaseClient;
  /** Database table name. */
  table: string;
  /** Field name used as the unique identifier. Default: 'id'. */
  idField?: string;
  /** Columns to search with ilike when `search` is provided. Default: none (search disabled). */
  searchColumns?: string[];
  /** Select specific columns. Default: '*'. */
  select?: string;
}

/** An update with no column to set: PostgREST answers it with no row, also when the row is there. */
const setsNothing = (data: object): boolean => Object.values(data).every((value) => value === undefined);

/** The rows of an answer. The client gives neither rows nor an error for a 404 without a body, which is no empty table. */
function answered<R>(data: R | null): R {
  if (data == null) throw new Error('Supabase error: an answer with neither rows nor an error (a wrong URL?)');
  return data;
}

export function createSupabaseProvider<T extends Record<string, any>>(
  options: SupabaseProviderOptions,
): DataProvider<T> {
  const { client, table, select = '*' } = options;
  const idField = options.idField ?? 'id';
  const searchColumns = options.searchColumns ?? [];

  async function getOne(id: string): Promise<T> {
    const { data, error } = await client
      .from(table)
      .select(select)
      .eq(idField, id)
      .single();

    if (error) {
      if (matchedNoRow(error)) throw notFound(id);
      throw new Error(`Supabase error: ${error.message}`);
    }

    return answered(data) as unknown as T;
  }

  return {
    async getList(params: GetListParams): Promise<GetListResult<T>> {
      let query = client.from(table).select(select, { count: 'exact' });

      // Apply filters
      if (params.filter) {
        query = applyFilter(query, params.filter) as typeof query;
      }

      // Apply search (OR across searchColumns using ilike)
      if (params.search && searchColumns.length > 0) {
        query = query.or(searchClause(searchColumns, params.search));
      }

      // Apply sorting
      if (params.sort && params.sort.length > 0) {
        for (const s of params.sort) {
          query = query.order(s.id, { ascending: !s.desc });
        }
      }

      // Apply pagination
      if (params.pagination) {
        const { page, pageSize } = params.pagination;
        const start = (page - 1) * pageSize;
        const end = start + pageSize - 1;
        query = query.range(start, end);
      }

      const { data, count, error } = await query;

      if (error) throw new Error(`Supabase error: ${error.message}`);

      return {
        data: answered(data) as unknown as T[],
        total: count ?? 0,
      };
    },

    getOne,

    async create(data: Partial<T>): Promise<T> {
      const { data: created, error } = await client
        .from(table)
        .insert(data)
        .select(select)
        .single();

      if (error) throw new Error(`Supabase error: ${error.message}`);
      return answered(created) as unknown as T;
    },

    async update(id: string, data: Partial<T>): Promise<T> {
      if (setsNothing(data)) return getOne(id);
      const { data: updated, error } = await client
        .from(table)
        .update(data)
        .eq(idField, id)
        .select(select)
        .single();

      if (error) {
        if (matchedNoRow(error)) throw notFound(id);
        throw new Error(`Supabase error: ${error.message}`);
      }

      return answered(updated) as unknown as T;
    },

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      const { data: updated, error } = setsNothing(data)
        ? await client.from(table).select(select).in(idField, ids)
        : await client.from(table).update(data).in(idField, ids).select(select);

      if (error) throw new Error(`Supabase error: ${error.message}`);
      return answered(updated) as unknown as T[];
    },

    async delete(id: string): Promise<void> {
      // PostgREST resolves a delete that matched no row, so ask for the deleted
      // rows back and reject when there are none (the DataProvider contract).
      const { data, error } = await client
        .from(table)
        .delete()
        .eq(idField, id)
        .select(idField);

      if (error) throw new Error(`Supabase error: ${error.message}`);
      if (answered(data).length === 0) throw notFound(id);
    },

    async deleteMany(ids: string[]): Promise<void> {
      // The rows are asked for only to tell a delete from a 404 without a body.
      const { data, error } = await client
        .from(table)
        .delete()
        .in(idField, ids)
        .select(idField);

      if (error) throw new Error(`Supabase error: ${error.message}`);
      answered(data);
    },

    async upsert(data: T): Promise<T> {
      const { data: result, error } = await client
        .from(table)
        .upsert(data)
        .select(select)
        .single();

      if (error) throw new Error(`Supabase error: ${error.message}`);
      return answered(result) as unknown as T;
    },

    getCapabilities(): ProviderCapabilities {
      return tableCapabilities(searchColumns);
    },
  };
}
