/**
 * Act as a signed-in person (the same rights as in the ActBell app / web console).
 * Uses the user APIs (/auth/v1, /app/v1, /admin/v1), not the API-key surface (/v1).
 *
 * Sign-in without a password: `deviceLogin()` sends an approval request to the person's
 * phone; they tap the 2-digit number shown here. Admin calls need role owner/admin.
 */
import { APIError, AuthenticationError } from './errors.js';
import { HttpClient, readProblem, userAgent, type FetchLike, type RawRequest, type RequestOptions } from './http.js';
import { DEFAULT_BASE_URL } from './client.js';
import type { Attachment, IngestLink, MyOpenWork, Page, Priority, StreamChange, Task, TaskStatus, TaskSummary } from './types.js';
import { Boards, Departments, Templates } from './resources/experimental.js';

const enc = encodeURIComponent;

export type Role = 'owner' | 'admin' | 'manager' | 'member' | 'viewer';

export interface UserTokens {
  access_token: string;
  refresh_token: string;
  expires_in?: number;
  org_id?: string | null;
  session_id?: string;
  user?: { id: string; email?: string | null; display_name?: string | null; [k: string]: unknown };
  orgs?: { id: string; name: string; role: Role }[];
}

export interface DeviceLoginStart {
  request_id: string;
  poll_secret: string;
  /** Show this to the person: they tap the same number on their phone. */
  match_code: string;
  expires_in: number;
  poll_interval: number;
}

export type DeviceLoginPoll = { status: 'pending' | 'denied' | 'expired' } | ({ status: 'approved' } & UserTokens);

export interface ActBellUserOptions {
  /** Any ActBell URL on the API host; `/v1` is stripped. Default: ACTBELL_BASE_URL or https://api.actbell.com/v1 */
  baseUrl?: string;
  tokens?: Pick<UserTokens, 'access_token' | 'refresh_token' | 'org_id'>;
  /** Called after every sign-in / refresh, to persist the new tokens (refresh tokens rotate). */
  onTokens?: (tokens: UserTokens) => void | Promise<void>;
  /**
   * For several processes sharing one stored sign-in (e.g. two MCP servers on one machine): refreshes run inside
   * `lock`, and `load` returns the tokens as stored now. If another process already rotated the refresh token, its
   * result is used instead of refreshing again (a second use of a rotated token signs everyone out).
   */
  syncTokens?: {
    lock<T>(fn: () => Promise<T>): Promise<T>;
    load(): Promise<Pick<UserTokens, 'access_token' | 'refresh_token' | 'org_id'> | undefined>;
  };
  fetch?: FetchLike;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface OncallSchedule {
  id?: string;
  name: string;
  rotation: { start: string; length_hours: number; users: string[] };
  overrides?: { user_id: string; start: string; end: string }[];
}

export type EscalationTarget =
  | { kind: 'assignees' }
  | { kind: 'user'; user_id: string }
  | { kind: 'team'; team_id: string }
  | { kind: 'on_call'; schedule_id: string; level?: number }
  | { kind: 'manager_of_assignees' };

export interface EscalationPolicy {
  id?: string;
  name: string;
  repeat_count?: number;
  repeat_after_s?: number;
  stop_on?: 'acknowledged' | 'resolved';
  steps: { delay_s: number; targets: EscalationTarget[]; channels?: ('push' | 'ai_call')[] }[];
}

export const API_KEY_SCOPES = [
  'tasks:read', 'tasks:write', 'alerts:write', 'attachments:write', 'comments:write', 'members:read', 'webhooks:manage',
  'templates:read', 'templates:write', 'boards:read', 'boards:write',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** A file for `attachFiles` / `uploadFiles` (max 20 per task; size limit set by the server). */
export interface UploadFile {
  data: Blob | ArrayBuffer | Uint8Array;
  filename: string;
  /** Default: the Blob's type, else application/octet-stream. */
  contentType?: string;
}

export interface StreamOptions {
  /** Stop the stream (the generator then ends without an error). */
  signal?: AbortSignal;
}

function toForm(files: UploadFile[]): FormData {
  if (!files.length) throw new TypeError('Pass at least one file');
  const form = new FormData();
  for (const f of files) {
    const type = f.contentType ?? (f.data instanceof Blob ? f.data.type : '') ?? '';
    const blob = f.data instanceof Blob && !f.contentType ? f.data : new Blob([f.data as BlobPart], { type: type || 'application/octet-stream' });
    form.append('file', blob, f.filename);
  }
  return form;
}

/** Splits a text/event-stream body into `{ event, id, data }` frames (comments and keep-alive pings are skipped). */
export async function* parseEventStream(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; id: string | undefined; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n');
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let event = 'message';
        let id: string | undefined;
        const data: string[] = [];
        for (const line of block.split('\n')) {
          if (!line || line.startsWith(':')) continue;
          const c = line.indexOf(':');
          const field = c < 0 ? line : line.slice(0, c);
          const v = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
          if (field === 'event') event = v;
          else if (field === 'id') id = v;
          else if (field === 'data') data.push(v);
        }
        if (data.length) yield { event, id, data: data.join('\n') };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function apiOrigin(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
}

export class ActBellUser {
  private readonly http: HttpClient;
  private tokens: Pick<UserTokens, 'access_token' | 'refresh_token' | 'org_id'> | undefined;
  private readonly onTokens?: ActBellUserOptions['onTokens'];
  private readonly sync?: ActBellUserOptions['syncTokens'];
  private refreshing: Promise<void> | undefined;
  /** Task templates (`/app/v1/templates`): everyone reads, managers and up write. */
  readonly templates: Templates;
  /** Action Boards and dashboards (`/app/v1/boards`): everyone reads, managers and up write. */
  readonly boards: Boards;
  /** Departments (แผนก): everyone reads, managers and up write. */
  readonly departments: Departments;

  constructor(options: ActBellUserOptions = {}) {
    const base = options.baseUrl ?? (typeof process !== 'undefined' ? process.env?.ACTBELL_BASE_URL : undefined) ?? DEFAULT_BASE_URL;
    this.http = new HttpClient({
      baseUrl: apiOrigin(base),
      timeoutMs: options.timeoutMs ?? 30_000,
      maxRetries: options.maxRetries ?? 2,
      fetch: options.fetch ?? (globalThis.fetch.bind(globalThis) as FetchLike),
    });
    this.tokens = options.tokens;
    this.onTokens = options.onTokens;
    this.sync = options.syncTokens;
    const app = <T>(r: Omit<RawRequest, 'noAuth'>) => this.request<T>({ ...r, path: `/app/v1${r.path}` });
    this.templates = new Templates(app);
    this.boards = new Boards(app);
    this.departments = new Departments(app);
  }

  get signedIn(): boolean {
    return !!this.tokens?.refresh_token;
  }

  get orgId(): string | null | undefined {
    return this.tokens?.org_id;
  }

  // ---------------- sign-in

  /** Step 1: ask the person's phone to approve. Show `match_code` to them. */
  deviceLoginStart(email: string, deviceName = 'ActBell SDK'): Promise<DeviceLoginStart> {
    return this.http.request({ method: 'POST', path: '/auth/v1/device/start', body: { email, device_name: deviceName }, noAuth: true });
  }

  /** Step 2: poll until approved. Stores tokens on success. */
  async deviceLoginPoll(start: Pick<DeviceLoginStart, 'request_id' | 'poll_secret'>): Promise<DeviceLoginPoll> {
    const r = await this.http.request<DeviceLoginPoll>({
      method: 'POST',
      path: '/auth/v1/device/poll',
      body: { request_id: start.request_id, poll_secret: start.poll_secret },
      noAuth: true,
    });
    if (r.status === 'approved') await this.setTokens(r);
    return r;
  }

  /** Both steps: calls `onCode(match_code)` and waits for approval (or throws on deny/expiry). */
  async deviceLogin(email: string, onCode: (matchCode: string, expiresIn: number) => void, opts: { deviceName?: string; signal?: AbortSignal } = {}): Promise<UserTokens> {
    const s = await this.deviceLoginStart(email, opts.deviceName);
    onCode(s.match_code, s.expires_in);
    const deadline = Date.now() + s.expires_in * 1000;
    while (Date.now() < deadline) {
      if (opts.signal?.aborted) throw new Error('Sign-in cancelled');
      await new Promise((r) => setTimeout(r, Math.max(1, s.poll_interval) * 1000));
      const p = await this.deviceLoginPoll(s);
      if (p.status === 'approved') return p as UserTokens;
      if (p.status !== 'pending') throw new AuthenticationError(401, { title: `Sign-in ${p.status}`, code: `login_${p.status}` }, new Headers());
    }
    throw new AuthenticationError(401, { title: 'Sign-in request expired', code: 'login_expired' }, new Headers());
  }

  /** New access token (and rotated refresh token). Pass `orgId` to switch organization. */
  async refresh(orgId?: string): Promise<UserTokens> {
    return this.sync ? this.sync.lock(() => this.doRefresh(orgId)) : this.doRefresh(orgId);
  }

  private async doRefresh(orgId?: string): Promise<UserTokens> {
    if (!this.tokens?.refresh_token) throw new AuthenticationError(401, { title: 'Not signed in', code: 'not_signed_in' }, new Headers());
    const r = await this.http.request<UserTokens>({
      method: 'POST',
      path: '/auth/v1/refresh',
      body: { refresh_token: this.tokens.refresh_token, ...(orgId ?? this.tokens.org_id ? { org_id: orgId ?? this.tokens.org_id } : {}) },
      noAuth: true,
      options: { maxRetries: 0 },
    });
    await this.setTokens(r);
    return r;
  }

  /** after a 401: refresh, unless another process sharing the stored sign-in already did */
  private async renew(): Promise<void> {
    if (!this.sync) {
      await this.doRefresh();
      return;
    }
    const sync = this.sync;
    await sync.lock(async () => {
      const stored = await sync.load().catch(() => undefined);
      if (stored?.refresh_token && stored.refresh_token !== this.tokens?.refresh_token) {
        this.tokens = { access_token: stored.access_token, refresh_token: stored.refresh_token, org_id: stored.org_id ?? null };
        return;
      }
      await this.doRefresh();
    });
  }

  async logout(): Promise<void> {
    if (this.tokens?.refresh_token)
      await this.http.request({ method: 'POST', path: '/auth/v1/logout', body: { refresh_token: this.tokens.refresh_token }, noAuth: true }).catch(() => undefined);
    this.tokens = undefined;
  }

  private async setTokens(t: UserTokens) {
    this.tokens = { access_token: t.access_token, refresh_token: t.refresh_token, org_id: t.org_id ?? null };
    await this.onTokens?.(t);
  }

  /** Authenticated call; refreshes once on 401. */
  async request<T>(req: Omit<RawRequest, 'noAuth'>): Promise<T> {
    if (!this.tokens) throw new AuthenticationError(401, { title: 'Not signed in. Call deviceLogin() first.', code: 'not_signed_in' }, new Headers());
    const send = () => {
      const headers = { ...req.options?.headers, authorization: `Bearer ${this.tokens!.access_token}` };
      return this.http.request<T>({ ...req, noAuth: true, options: { ...req.options, headers } });
    };
    try {
      return await send();
    } catch (e) {
      if (!(e instanceof AuthenticationError) || !this.tokens.refresh_token) throw e;
      this.refreshing ??= this.renew().finally(() => (this.refreshing = undefined));
      await this.refreshing;
      return send();
    }
  }

  // ---------------- me and organizations

  me(): Promise<{ user: Record<string, unknown>; orgs: { id: string; name: string; role: Role }[]; org_id: string | null; role: Role | null }> {
    return this.request({ method: 'GET', path: '/app/v1/me' });
  }

  updateMe(patch: { display_name?: string; phone?: string | null; locale?: 'th-TH' | 'en-US' }) {
    return this.request({ method: 'PATCH', path: '/app/v1/me', body: patch });
  }

  /** Creates an org (you become owner) and switches to it. */
  async createOrg(params: { name: string; timezone?: string; first_project_name?: string }) {
    const r = await this.request<{ org: { id: string; name: string; role: Role; first_project_id: string } }>({ method: 'POST', path: '/app/v1/orgs', body: params });
    await this.refresh(r.org.id);
    return r.org;
  }

  switchOrg(orgId: string): Promise<UserTokens> {
    return this.refresh(orgId);
  }

  /** Signed-in sessions of this person (phones, web, AI agents). */
  listSessions(): Promise<{ data: { id: string; method: string; device_name: string | null; user_agent: string | null; ip: string | null; last_used_at: string; expires_at: string; current: boolean }[] }> {
    return this.request({ method: 'GET', path: '/app/v1/sessions' });
  }
  /** Sign a session out immediately. */
  revokeSession(sessionId: string): Promise<void> {
    return this.request({ method: 'DELETE', path: `/app/v1/sessions/${enc(sessionId)}` });
  }

  // ---------------- projects and members

  listProjects(includeArchived = false): Promise<Page<Record<string, unknown>>> {
    return this.request({ method: 'GET', path: '/app/v1/projects', query: { include_archived: includeArchived || undefined } });
  }
  createProject(params: { name: string; kind?: 'sales' | 'factory' | 'general' }) {
    return this.request<Record<string, unknown>>({ method: 'POST', path: '/app/v1/projects', body: params });
  }
  updateProject(projectId: string, patch: { name?: string; kind?: 'sales' | 'factory' | 'general'; archived?: boolean }) {
    return this.request<Record<string, unknown>>({ method: 'PATCH', path: `/app/v1/projects/${enc(projectId)}`, body: patch });
  }
  listMembers(projectId?: string): Promise<{ data: Record<string, unknown>[] }> {
    return this.request({ method: 'GET', path: projectId ? `/app/v1/projects/${enc(projectId)}/members` : '/app/v1/members' });
  }
  addProjectMembers(projectId: string, userIds: string[]): Promise<void> {
    return this.request({ method: 'POST', path: `/app/v1/projects/${enc(projectId)}/members`, body: { user_ids: userIds } });
  }
  /** Remove a person from a project (managers and up). */
  removeProjectMember(projectId: string, userId: string): Promise<void> {
    return this.request({ method: 'DELETE', path: `/app/v1/projects/${enc(projectId)}/members/${enc(userId)}` });
  }
  updateMember(userId: string, patch: { role?: Exclude<Role, 'owner'>; active?: boolean; external_id?: string | null }) {
    return this.request<{ ok: boolean }>({ method: 'PATCH', path: `/app/v1/members/${enc(userId)}`, body: patch });
  }

  // ---------------- invites

  createInvite(params: { email?: string; role?: Exclude<Role, 'owner'>; project_ids?: string[]; max_uses?: number; expires_in_days?: number }) {
    return this.request<Record<string, unknown> & { token: string; invite_url: string }>({ method: 'POST', path: '/app/v1/invites', body: params });
  }
  listInvites(): Promise<{ data: Record<string, unknown>[] }> {
    return this.request({ method: 'GET', path: '/app/v1/invites' });
  }
  revokeInvite(inviteId: string): Promise<void> {
    return this.request({ method: 'DELETE', path: `/app/v1/invites/${enc(inviteId)}` });
  }

  // ---------------- ingest links and test alert

  /** The project's one active ingest link (managers and up), or null. Shows the token when it is viewable. */
  async getIngestLink(projectId: string): Promise<IngestLink | null> {
    const r = await this.request<{ link: IngestLink | null }>({ method: 'GET', path: `/app/v1/projects/${enc(projectId)}/ingest-link` });
    return r.link;
  }
  /** Makes a new ingest link; the old one stops working at once. */
  async regenerateIngestLink(projectId: string): Promise<IngestLink> {
    const r = await this.request<{ link: IngestLink }>({ method: 'POST', path: `/app/v1/projects/${enc(projectId)}/ingest-link/regenerate` });
    return r.link;
  }
  listIngestTokens(projectId: string): Promise<{ data: Record<string, unknown>[] }> {
    return this.request({ method: 'GET', path: `/app/v1/projects/${enc(projectId)}/ingest-tokens` });
  }
  /** The returned `url` / `token` is shown only once. */
  createIngestToken(projectId: string, params: { name?: string; defaults?: { priority?: Priority; assignees?: Record<string, string>[] } } = {}) {
    return this.request<{ id: string; token: string; url: string }>({ method: 'POST', path: `/app/v1/projects/${enc(projectId)}/ingest-tokens`, body: params });
  }
  revokeIngestToken(projectId: string, tokenId: string): Promise<void> {
    return this.request({ method: 'DELETE', path: `/app/v1/projects/${enc(projectId)}/ingest-tokens/${enc(tokenId)}` });
  }
  /** Sends a real test alert assigned to yourself. */
  testAlert(projectId: string, params: { priority?: 'critical' | 'high' | 'normal'; title?: string } = {}) {
    return this.request<Record<string, unknown>>({ method: 'POST', path: `/app/v1/projects/${enc(projectId)}/test-alert`, body: params });
  }

  // ---------------- tasks (as this person)

  /** Default: my unfinished tasks. `assignee: 'any'` for all you can see; `status: 'any'` for every status. */
  listTasks(params: { project_id?: string; department_id?: string; type?: string; q?: string; assignee?: 'me' | 'any' | string; status?: 'any' | TaskStatus | TaskStatus[]; priority?: Priority; tag?: string; source_ref?: string; updated_since?: string; limit?: number; cursor?: string } = {}): Promise<Page<Task>> {
    return this.request({ method: 'GET', path: '/app/v1/tasks', query: { ...params } });
  }
  /** No assignees = assigned to yourself. */
  /** With `type` = template key or id, the template fills title/description/priority/project you leave out. */
  createTask(params: { project_id?: string; department_id?: string; title?: string; type?: string; description?: string; priority?: Priority; assignee_ids?: string[]; due_at?: string; tags?: string[]; fields?: Record<string, unknown> }): Promise<Task> {
    return this.request({ method: 'POST', path: '/app/v1/tasks', body: params });
  }
  getTask(taskId: string): Promise<Task> {
    return this.request({ method: 'GET', path: `/app/v1/tasks/${enc(taskId)}` });
  }
  updateTask(taskId: string, patch: { status?: TaskStatus; department_id?: string | null; assignee_ids?: string[]; fields?: Record<string, unknown>; title?: string; description?: string; due_at?: string | null; priority?: Priority; resolution_note?: string }, options?: RequestOptions & { ifMatch?: string }): Promise<Task> {
    const { ifMatch, ...rest } = options ?? {};
    return this.request({ method: 'PATCH', path: `/app/v1/tasks/${enc(taskId)}`, body: patch, options: ifMatch ? { ...rest, headers: { ...rest.headers, 'if-match': ifMatch } } : rest });
  }
  acknowledgeTask(taskId: string): Promise<Task> {
    return this.request({ method: 'POST', path: `/app/v1/tasks/${enc(taskId)}/acknowledge` });
  }
  /** Press an action button on a task (as if tapped in the app). */
  pressAction(taskId: string, actionId: string, params: { comment?: string; inputs?: Record<string, unknown> } = {}) {
    return this.request<{ task: Task; message: string | null }>({ method: 'POST', path: `/app/v1/tasks/${enc(taskId)}/actions/${enc(actionId)}`, body: params });
  }
  addComment(taskId: string, text: string) {
    return this.request<Record<string, unknown>>({ method: 'POST', path: `/app/v1/tasks/${enc(taskId)}/comments`, body: { text } });
  }
  listComments(taskId: string, limit?: number): Promise<{ data: Record<string, unknown>[] }> {
    return this.request({ method: 'GET', path: `/app/v1/tasks/${enc(taskId)}/comments`, query: { limit } });
  }
  timeline(taskId: string): Promise<{ data: Record<string, unknown>[] }> {
    return this.request({ method: 'GET', path: `/app/v1/tasks/${enc(taskId)}/timeline` });
  }
  notifications(): Promise<{ data: Record<string, unknown>[] }> {
    return this.request({ method: 'GET', path: '/app/v1/notifications' });
  }
  /** Home screen numbers: my open/late work and the most urgent task; managers also get per-person counts. */
  taskSummary(params: { project_id?: string } = {}): Promise<TaskSummary> {
    return this.request({ method: 'GET', path: '/app/v1/tasks/summary', query: { ...params } });
  }
  /** My open work across all projects, most urgent first (max 20; the Android home-screen widget). */
  myOpenWork(): Promise<MyOpenWork> {
    return this.request({ method: 'GET', path: '/app/v1/widget/tasks' });
  }

  // ---------------- files

  /** Attach photos/files to a task (max 20 per task). Returns the saved files. */
  async attachFiles(taskId: string, files: UploadFile[]): Promise<{ data: Attachment[] }> {
    return this.request({ method: 'POST', path: `/app/v1/tasks/${enc(taskId)}/attachments`, body: toForm(files) });
  }
  /**
   * Upload files before the task exists: put the returned `att_…` ids in a photo field of `createTask` /
   * `updateTask`. Files not used within 24 h are deleted.
   */
  async uploadFiles(files: UploadFile[]): Promise<{ data: Attachment[] }> {
    return this.request({ method: 'POST', path: '/app/v1/uploads', body: toForm(files) });
  }

  // ---------------- live changes

  /**
   * Live change hints for the current organization (`GET /app/v1/stream`, Server-Sent Events). Each item says
   * what changed (`task.updated` on `tsk_…` with `seq`); refetch what you show. Only projects you can see.
   * The stream ends when the server restarts (deploys): reconnect after a short random delay and refetch.
   *
   * ```ts
   * for await (const c of user.stream({ signal })) if (c.aggregate?.type === 'task') refresh(c.aggregate.id);
   * ```
   */
  async *stream(options: StreamOptions = {}): AsyncGenerator<StreamChange> {
    if (!this.tokens) throw new AuthenticationError(401, { title: 'Not signed in. Call deviceLogin() first.', code: 'not_signed_in' }, new Headers());
    const url = this.http.opts.baseUrl.replace(/\/+$/, '') + '/app/v1/stream';
    const open = () =>
      this.http.opts.fetch(url, {
        method: 'GET',
        headers: { accept: 'text/event-stream', 'user-agent': userAgent(), authorization: `Bearer ${this.tokens!.access_token}` },
        signal: options.signal,
      });
    let res: Response;
    try {
      res = await open();
      if (res.status === 401 && this.tokens.refresh_token) {
        await res.body?.cancel().catch(() => undefined);
        this.refreshing ??= this.renew().finally(() => (this.refreshing = undefined));
        await this.refreshing;
        res = await open();
      }
    } catch (e) {
      if (options.signal?.aborted) return;
      throw e;
    }
    if (!res.ok || !res.body) throw APIError.from(res.status, await readProblem(res), res.headers);
    try {
      for await (const f of parseEventStream(res.body)) {
        if (f.event !== 'change') continue;
        let d: { type?: string; aggregate?: StreamChange['aggregate']; seq?: number | null };
        try {
          d = JSON.parse(f.data);
        } catch {
          continue;
        }
        yield { id: f.id ?? '', type: d.type as StreamChange['type'], aggregate: d.aggregate ?? null, seq: d.seq ?? d.aggregate?.seq ?? null };
      }
    } catch (e) {
      if (options.signal?.aborted) return;
      throw e;
    }
  }

  // ---------------- admin (owner/admin only)

  /** Dashboard numbers: totals, MTTA/MTTR, per day, per project, top alerts, responders. Default range: last 30 days. */
  stats(params: { from?: string; to?: string; project_id?: string } = {}): Promise<Record<string, unknown>> {
    return this.request({ method: 'GET', path: '/admin/v1/stats', query: { ...params } });
  }
  listApiKeys(): Promise<{ data: Record<string, unknown>[] }> {
    return this.request({ method: 'GET', path: '/admin/v1/api-keys' });
  }
  /** The returned `key` is shown only once. */
  createApiKey(params: { name: string; scopes: ApiKeyScope[]; mode?: 'live' | 'test'; project_ids?: string[]; rate_limit_per_min?: number }) {
    return this.request<{ id: string; key: string; note?: string }>({ method: 'POST', path: '/admin/v1/api-keys', body: params });
  }
  revokeApiKey(keyId: string): Promise<void> {
    return this.request({ method: 'DELETE', path: `/admin/v1/api-keys/${enc(keyId)}` });
  }
  listEscalationPolicies(): Promise<{ data: EscalationPolicy[] }> {
    return this.request({ method: 'GET', path: '/admin/v1/escalation-policies' });
  }
  createEscalationPolicy(policy: EscalationPolicy): Promise<EscalationPolicy> {
    return this.request({ method: 'POST', path: '/admin/v1/escalation-policies', body: policy });
  }
  updateEscalationPolicy(policyId: string, policy: EscalationPolicy): Promise<EscalationPolicy> {
    return this.request({ method: 'PUT', path: `/admin/v1/escalation-policies/${enc(policyId)}`, body: policy });
  }
  setProjectDefaultPolicy(projectId: string, policyId: string | null) {
    return this.request<Record<string, unknown>>({ method: 'PUT', path: `/admin/v1/projects/${enc(projectId)}/default-policy`, body: { escalation_policy_id: policyId } });
  }
  listOncallSchedules(): Promise<{ data: OncallSchedule[] }> {
    return this.request({ method: 'GET', path: '/admin/v1/oncall-schedules' });
  }
  createOncallSchedule(schedule: OncallSchedule): Promise<OncallSchedule> {
    return this.request({ method: 'POST', path: '/admin/v1/oncall-schedules', body: schedule });
  }
  updateOncallSchedule(scheduleId: string, schedule: OncallSchedule): Promise<OncallSchedule> {
    return this.request({ method: 'PUT', path: `/admin/v1/oncall-schedules/${enc(scheduleId)}`, body: schedule });
  }
  whoIsOnCall(scheduleId: string, params: { at?: string; levels?: number } = {}) {
    return this.request<{ at: string; on_call: { level: number; user_id: string | null }[] }>({ method: 'GET', path: `/admin/v1/oncall-schedules/${enc(scheduleId)}/now`, query: { ...params } });
  }
}
