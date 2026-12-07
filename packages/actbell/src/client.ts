import { HttpClient, type FetchLike, type RequestOptions } from './http.js';
import { Alerts, type TriggerParams } from './resources/alerts.js';
import { Boards, Departments, Templates, type Requester } from './resources/experimental.js';
import { parseIngestTarget, sendIngest, type IngestImage } from './resources/ingest.js';
import { Projects } from './resources/projects.js';
import { Tasks } from './resources/tasks.js';
import { WebhookEndpoints } from './resources/webhooks.js';
import type { AlertAccepted, IngestMessage, KeyInfo } from './types.js';

export const DEFAULT_BASE_URL = 'https://api.actbell.com/v1';

export interface ActBellOptions {
  /** `tk_live_...` or `tk_test_...` (sandbox, no real calls or pushes). Default: `ACTBELL_API_KEY`. */
  apiKey?: string;
  /** Default: `ACTBELL_BASE_URL`, else https://api.actbell.com/v1 */
  baseUrl?: string;
  /** Used when a call leaves out `project_id`. Default: `ACTBELL_PROJECT_ID`. */
  projectId?: string;
  /** Pin API behaviour to a date, sent as `Api-Version` (for example `2026-12-01`). */
  apiVersion?: string;
  /** Per request. Default 30000. */
  timeoutMs?: number;
  /** Retries on network errors, 408, 429 and 5xx. POST/PATCH carry an Idempotency-Key so retries never duplicate. Default 2. */
  maxRetries?: number;
  /** Custom fetch (proxies, tests). Default: global fetch. */
  fetch?: FetchLike;
  defaultHeaders?: Record<string, string>;
  /**
   * API keys must never ship in a browser or mobile app. The client refuses to start in a
   * browser unless you set this, for example in an internal tool behind your own login.
   */
  dangerouslyAllowBrowser?: boolean;
}

function env(name: string): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[name] || undefined : undefined;
}

/**
 * ActBell API client.
 *
 * ```ts
 * import { ActBell } from 'actbell';
 * const actbell = new ActBell({ apiKey: process.env.ACTBELL_API_KEY, projectId: 'prj_factory_a' });
 * await actbell.alerts.trigger({ title: 'Press P-07 over 95°C', priority: 'critical', dedup_key: 'line2/p07/overheat' });
 * ```
 */
export class ActBell {
  readonly tasks: Tasks;
  readonly alerts: Alerts;
  readonly projects: Projects;
  readonly webhooks: WebhookEndpoints;
  /** @experimental */
  readonly templates: Templates;
  /** @experimental */
  /** Departments of a project (read only with an API key). */
  readonly departments: Departments;
  readonly boards: Boards;
  readonly baseUrl: string;
  readonly projectId: string | undefined;
  private readonly http: HttpClient;

  constructor(options: ActBellOptions = {}) {
    const isBrowser = typeof (globalThis as { window?: { document?: unknown } }).window?.document !== 'undefined';
    if (isBrowser && !options.dangerouslyAllowBrowser) {
      throw new Error('ActBell API keys must not be used in a browser. Call ActBell from your server, or set dangerouslyAllowBrowser.');
    }
    const fetchImpl = options.fetch ?? (globalThis.fetch?.bind(globalThis) as FetchLike | undefined);
    if (!fetchImpl) throw new Error('No fetch available. Use Node 20+ or pass { fetch }.');
    this.baseUrl = options.baseUrl ?? env('ACTBELL_BASE_URL') ?? DEFAULT_BASE_URL;
    this.projectId = options.projectId ?? env('ACTBELL_PROJECT_ID');
    this.http = new HttpClient({
      baseUrl: this.baseUrl,
      apiKey: options.apiKey ?? env('ACTBELL_API_KEY'),
      apiVersion: options.apiVersion,
      timeoutMs: options.timeoutMs ?? 30_000,
      maxRetries: options.maxRetries ?? 2,
      fetch: fetchImpl,
      defaultHeaders: options.defaultHeaders,
    });
    this.tasks = new Tasks(this.http, this.projectId);
    this.alerts = new Alerts(this.http, this.projectId);
    this.projects = new Projects(this.http);
    this.webhooks = new WebhookEndpoints(this.http);
    const req: Requester = (r) => this.http.request(r);
    this.templates = new Templates(req);
    this.boards = new Boards(req);
    this.departments = new Departments(req);
  }

  /** Who am I: key name, org, mode (live/test), scopes, allowed projects. */
  me(options?: RequestOptions): Promise<KeyInfo> {
    return this.http.request({ method: 'GET', path: '/me', options });
  }

  /**
   * Quickest way to ring someone: trigger an alert with a title.
   * `actbell.send('Line 2 stopped')` or `actbell.send({ title, priority: 'high', dedup_key })`.
   */
  send(message: string | TriggerParams, options?: RequestOptions): Promise<AlertAccepted> {
    return this.alerts.trigger(typeof message === 'string' ? { title: message } : message, options);
  }

  /**
   * Send through an ingest token (`ing_...` or the full ingest URL). No API key needed.
   * Static so it works without constructing a keyed client.
   */
  static async ingest(
    tokenOrUrl: string,
    message: string | IngestMessage,
    options: { image?: IngestImage; baseUrl?: string; fetch?: FetchLike; timeoutMs?: number; maxRetries?: number } & RequestOptions = {},
  ): Promise<AlertAccepted> {
    const { baseUrl, fetch: f, timeoutMs, maxRetries, ...rest } = options;
    const target = parseIngestTarget(tokenOrUrl);
    const http = new HttpClient({
      baseUrl: target.baseUrl ?? baseUrl ?? env('ACTBELL_BASE_URL') ?? DEFAULT_BASE_URL,
      timeoutMs: timeoutMs ?? 30_000,
      maxRetries: maxRetries ?? 2,
      fetch: f ?? (globalThis.fetch.bind(globalThis) as FetchLike),
    });
    return sendIngest(http, target.token, message, rest);
  }
}
