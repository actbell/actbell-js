/** RFC 9457 problem details as returned by the ActBell API. */
export interface Problem {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  instance?: string;
  code?: string;
  request_id?: string;
  errors?: { pointer: string; message: string }[];
  [extra: string]: unknown;
}

/** Base class for every error thrown by this package. */
export class ActBellError extends Error {
  override name = 'ActBellError';
}

/** The API answered with a non-2xx status. */
export class APIError extends ActBellError {
  override name = 'APIError';
  readonly status: number;
  readonly code: string | undefined;
  readonly requestId: string | undefined;
  readonly problem: Problem;
  readonly headers: Headers;

  constructor(status: number, problem: Problem, headers: Headers) {
    const msg = problem.detail || problem.title || `HTTP ${status}`;
    super(problem.code ? `${status} ${problem.code}: ${msg}` : `${status}: ${msg}`);
    this.status = status;
    this.code = problem.code;
    this.requestId = problem.request_id ?? headers.get('x-request-id') ?? undefined;
    this.problem = problem;
    this.headers = headers;
  }

  /** Field errors for 422 responses (`pointer` is a JSON Pointer such as `/assignees/0/external_id`). */
  get errors(): { pointer: string; message: string }[] {
    return Array.isArray(this.problem.errors) ? this.problem.errors : [];
  }

  static from(status: number, problem: Problem, headers: Headers): APIError {
    switch (status) {
      case 400:
        return new BadRequestError(status, problem, headers);
      case 401:
        return new AuthenticationError(status, problem, headers);
      case 403:
        return new PermissionDeniedError(status, problem, headers);
      case 404:
        return new NotFoundError(status, problem, headers);
      case 409:
        return new ConflictError(status, problem, headers);
      case 412:
        return new PreconditionFailedError(status, problem, headers);
      case 422:
        return new ValidationError(status, problem, headers);
      case 429:
        return problem.code === 'quota_exceeded' ? new QuotaExceededError(status, problem, headers) : new RateLimitError(status, problem, headers);
      default:
        return status >= 500 ? new InternalServerError(status, problem, headers) : new APIError(status, problem, headers);
    }
  }
}

export class BadRequestError extends APIError { override name = 'BadRequestError'; }
/** Missing, wrong or revoked API key / ingest token. */
export class AuthenticationError extends APIError { override name = 'AuthenticationError'; }
/** Key lacks the scope, or has no access to the project. */
export class PermissionDeniedError extends APIError { override name = 'PermissionDeniedError'; }
export class NotFoundError extends APIError { override name = 'NotFoundError'; }
/** Idempotency-Key reused with a different body, or the first request is still running. */
export class ConflictError extends APIError { override name = 'ConflictError'; }
/** `If-Match` etag did not match: someone changed the task first. */
export class PreconditionFailedError extends APIError { override name = 'PreconditionFailedError'; }
export class ValidationError extends APIError { override name = 'ValidationError'; }
export class InternalServerError extends APIError { override name = 'InternalServerError'; }
export class RateLimitError extends APIError {
  override name = 'RateLimitError';
  /** Seconds to wait, from `Retry-After`. */
  get retryAfter(): number | undefined {
    const h = this.headers.get('retry-after');
    const v = h === null || h.trim() === '' ? NaN : Number(h);
    return Number.isFinite(v) && v >= 0 ? v : undefined;
  }
}

/**
 * The organization used up a plan quota (alerts per minute, tasks per day, file storage).
 * `quota` says which one; `retryAfter` is set for time windows and missing for storage.
 */
export class QuotaExceededError extends RateLimitError {
  override name = 'QuotaExceededError';
  get quota(): { quota?: string; limit?: number; used?: number } {
    const p = this.problem as Problem & { quota?: string; limit?: number; used?: number };
    return { quota: p.quota, limit: p.limit, used: p.used };
  }
}

/** Network failure before any HTTP response. */
export class APIConnectionError extends ActBellError {
  override name = 'APIConnectionError';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

export class APITimeoutError extends APIConnectionError {
  override name = 'APITimeoutError';
}

/** Webhook signature or timestamp check failed. */
export class WebhookVerificationError extends ActBellError {
  override name = 'WebhookVerificationError';
}
