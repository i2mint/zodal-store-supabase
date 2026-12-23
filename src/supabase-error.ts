/**
 * What an error of this package keeps of the server's answer: `status`, by which a caller tells a refusal (a
 * constraint, a policy: the same write would be refused again) from a failure, and `code`, PostgreSQL's or
 * PostgREST's own.
 */

interface Answered {
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
}

/** An HTTP status that says what went wrong; `0` is what the client gives for no answer. */
const failureStatus = (value: unknown): number | undefined => {
  const status = Number(value);
  return Number.isInteger(status) && status >= 400 && status < 600 ? status : undefined;
};

/**
 * `error`, with the status and code of `answer`. Storage may answer 400 and give the status it means in
 * `statusCode`.
 */
export function withAnswer<E extends Error>(error: E, answer: unknown, httpStatus?: number): E {
  const { status, statusCode, code } = (answer ?? {}) as Answered;
  const known = failureStatus(statusCode) ?? failureStatus(status) ?? failureStatus(httpStatus);
  return Object.assign(error, known === undefined ? {} : { status: known }, code ? { code } : {});
}

/** The error for a table request that failed. `status`: the client gives it beside `error`, not in it. */
export function tableError(error: { message: string; code?: string }, status?: number): Error {
  return withAnswer(new Error(`Supabase error: ${error.message}`, { cause: error }), error, status);
}

/** PostgreSQL's `unique_violation`: there is such a row, also when a policy hides it. */
export const isDuplicate = (error: unknown): boolean => (error as Answered | null)?.code === '23505';
