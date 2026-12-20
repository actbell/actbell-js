import { APIConnectionError, APIError, APITimeoutError, type Problem } from './errors.js';
import { VERSION } from './version.js';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface HttpOptions {
  baseUrl: string;
  apiKey?: string;
  apiVersion?: string;
  timeoutMs: number;
  maxRetries: number;
  fetch: FetchLike;
  defaultHeaders?: Record<string, string>;
  /** For tests: replace the sleep between retries. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  /** Sent as `Idempotency-Key`. POST/PATCH get a random one when you leave it out, so retries are safe
   *  (the API honours it on every POST/PATCH/DELETE of /v1 and /app/v1 since backend R2-65, Dec 2026). */
  idempotencyKey?: string;
  /**
   * Sent as `x-request-id` (1–64 of A-Z a-z 0-9 . _ : -). Every event the call causes (webhooks, live stream)
   * then carries it as `trace_id`, so you can match a webhook back to the request that caused it.
   */
  traceId?: string;
  /** Extra headers for this call only. */
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
}

export interface RawRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
  /** Defaults to application/json when `body` is a plain value. */
  contentType?: string;
  /** Send without the API key (ingest token URLs). */
  noAuth?: boolean;
  options?: RequestOptions;
}

const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export function buildQuery(query: Record<string, unknown> | undefined): string {
  if (!query) return '';
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      if (v.length) sp.set(k, v.join(','));
    } else if (v instanceof Date) sp.set(k, v.toISOString());
    else sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export function userAgent(): string {
  const node = typeof process !== 'undefined' && process.versions?.node ? ` node/${process.versions.node}` : '';
  return `actbell-js/${VERSION}${node}`;
}

export function randomId(): string {
  return globalThis.crypto.randomUUID();
}

export class HttpClient {
  constructor(readonly opts: HttpOptions) {}

  async request<T>(req: RawRequest): Promise<T> {
    const { method, options = {} } = req;
    const url = this.opts.baseUrl.replace(/\/+$/, '') + req.path + buildQuery(req.query);
    const headers: Record<string, string> = {
      accept: 'application/json, application/problem+json',
      'user-agent': userAgent(),
      ...this.opts.defaultHeaders,
    };
    if (!req.noAuth) {
      if (!this.opts.apiKey) throw new APIConnectionError('Missing API key. Pass { apiKey } or set ACTBELL_API_KEY.');
      headers.authorization = `Bearer ${this.opts.apiKey}`;
    }
    if (this.opts.apiVersion) headers['api-version'] = this.opts.apiVersion;
    let body: BodyInit | undefined;
    if (req.body !== undefined) {
      if (typeof req.body === 'string' || req.body instanceof FormData || req.body instanceof URLSearchParams) {
        body = req.body;
        if (req.contentType) headers['content-type'] = req.contentType;
      } else {
        body = JSON.stringify(req.body);
        headers['content-type'] = req.contentType ?? 'application/json';
      }
    }
    if (method === 'POST' || method === 'PATCH') headers['idempotency-key'] = options.idempotencyKey ?? randomId();
    else if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
    if (options.traceId) {
      if (!/^[A-Za-z0-9._:-]{1,64}$/.test(options.traceId)) throw new TypeError('traceId must be 1-64 characters of A-Z a-z 0-9 . _ : -');
      headers['x-request-id'] = options.traceId;
    }
    Object.assign(headers, options.headers);

    const maxRetries = options.maxRetries ?? this.opts.maxRetries;
    const timeoutMs = options.timeoutMs ?? this.opts.timeoutMs;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      try {
        res = await this.opts.fetch(url, { method, headers, body, signal });
      } catch (err) {
        if (options.signal?.aborted) throw err;
        const isTimeout = timeout.aborted;
        if (attempt < maxRetries) {
          await sleep(backoff(attempt));
          continue;
        }
        if (isTimeout) throw new APITimeoutError(`Request timed out after ${timeoutMs} ms: ${method} ${req.path}`, { cause: err });
        throw new APIConnectionError(`Could not reach ActBell API (${method} ${req.path}): ${(err as Error)?.message ?? err}`, { cause: err });
      }

      if (res.ok) {
        if (res.status === 204) return undefined as T;
        const text = await res.text();
        if (!text) return undefined as T;
        try {
          return JSON.parse(text) as T;
        } catch {
          return text as T;
        }
      }

      if (attempt < maxRetries && RETRY_STATUS.has(res.status)) {
        // A used-up quota (tasks per day, storage) does not clear in a few seconds: fail now instead of waiting.
        if (res.status === 429 && !shortRetryAfter(res.headers)) {
          const problem = await readProblem(res);
          if (problem.code === 'quota_exceeded') throw APIError.from(res.status, problem, res.headers);
          await sleep(retryDelay(res.headers, attempt));
          continue;
        }
        await res.body?.cancel().catch(() => undefined);
        await sleep(retryDelay(res.headers, attempt));
        continue;
      }
      throw APIError.from(res.status, await readProblem(res), res.headers);
    }
  }
}

export async function readProblem(res: Response): Promise<Problem> {
  const text = await res.text().catch(() => '');
  try {
    const j = JSON.parse(text);
    if (j && typeof j === 'object') {
      const p = j as Problem & { message?: unknown; error?: unknown };
      // Non-problem JSON errors (for example a framework's default 404): keep their message.
      if (!p.title && !p.detail) {
        if (typeof p.error === 'string') p.title = p.error;
        if (typeof p.message === 'string') p.detail = p.message;
      }
      return p;
    }
  } catch {
    /* not JSON */
  }
  return { status: res.status, title: res.statusText || `HTTP ${res.status}`, detail: text.slice(0, 500) || undefined };
}

function backoff(attempt: number): number {
  const base = Math.min(500 * 2 ** attempt, 8000);
  return base / 2 + Math.random() * (base / 2);
}

/** Retry-After present and at most 60 s. */
function shortRetryAfter(headers: Headers): boolean {
  const ra = headers.get('retry-after');
  if (!ra) return false;
  const secs = Number(ra);
  if (Number.isFinite(secs)) return secs >= 0 && secs <= 60;
  const date = Date.parse(ra);
  return !Number.isNaN(date) && date - Date.now() <= 60_000;
}

function retryDelay(headers: Headers, attempt: number): number {
  const ra = headers.get('retry-after');
  if (ra) {
    const secs = Number(ra);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60_000);
    const date = Date.parse(ra);
    if (!Number.isNaN(date)) return Math.min(Math.max(date - Date.now(), 0), 60_000);
  }
  return backoff(attempt);
}
