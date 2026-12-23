/**
 * What an error of this package keeps of the server's answer: `status`, by which a caller tells a refusal (a
 * constraint, a policy: the same write would be refused again) from a failure, and `code`, PostgreSQL's or
 * PostgREST's own.
 */

interface Answered {
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
  message?: unknown;
}

/** An HTTP status that says what went wrong; `0` is what the client gives for no answer. */
const failureStatus = (value: unknown): number | undefined => {
  const status = Number(value);
  return Number.isInteger(status) && status >= 400 && status < 600 ? status : undefined;
};

/** Storage says 403 for a token that is expired or not valid too, and only the message tells it from a policy. */
const isAboutTheToken = (status: number | undefined, { statusCode, message }: Answered): boolean =>
  status === 403 && statusCode !== undefined && !/row-level security|access denied/i.test(String(message));
/** A 4xx for what passes, and is not about the record: a locked object, a database that is read-only for now. */
const mayPass = (status: number | undefined, { code }: Answered): boolean => status === 423 || code === '25006';

/**
 * `error`, with the status and code of `answer`. Storage may answer 400 and give the status it means in
 * `statusCode`. The status is one that a caller can go by: 401 for any bad token, none for what may pass.
 */
export function withAnswer<E extends Error>(error: E, answer: unknown, httpStatus?: number): E {
  const given = (answer ?? {}) as Answered;
  const status = failureStatus(given.statusCode) ?? failureStatus(given.status) ?? failureStatus(httpStatus);
  if (status === undefined) return error; // no answer: a `code` there is the network's (`ECONNRESET`), not the server's
  const known = isAboutTheToken(status, given) ? 401 : mayPass(status, given) ? undefined : status;
  return Object.assign(error, known === undefined ? {} : { status: known }, given.code ? { code: given.code } : {});
}

/** The error for a table request that failed. `status`: the client gives it beside `error`, not in it. */
export function tableError(error: { message: string; code?: string }, status?: number): Error {
  return withAnswer(new Error(`Supabase error: ${error.message}`, { cause: error }), error, status);
}

/** The rows of an answer. The client gives neither rows nor an error for a 404 without a body, which is no empty table. */
export function answered<R>(data: R | null): R {
  if (data == null) throw new Error('Supabase error: an answer with neither rows nor an error (a wrong URL?)');
  return data;
}

/** Did the server refuse, so that the request is over and nothing was done? Without such an answer it may still be under way. */
export const isRefused = (error: unknown): boolean => {
  const { status, code } = (error ?? {}) as Answered;
  return code !== undefined || (Number(status) >= 400 && Number(status) < 500 && Number(status) !== 408);
};

/**
 * Is there a row with this id already, also one that a policy hides? `undefined`: a value that must be unique is
 * taken, and PostgreSQL does not say which (it names the column only to a role that row-level security leaves alone).
 */
export function isIdTaken(error: unknown, { table, idField }: { table: string; idField: string }): boolean | undefined {
  if ((error as Answered | null)?.code !== '23505') return false;
  const { details, message } = ((error as Error).cause ?? {}) as { details?: unknown; message?: unknown };
  const columns = /^Key \((.*?)\)=/.exec(String(details))?.[1];
  if (columns !== undefined) return columns.replaceAll('"', '') === idField;
  // The key of a table is `id`, unless told otherwise; another `idField` may be a second unique column.
  return idField === 'id' && String(message).includes(`"${table}_pkey"`) ? true : undefined;
}
