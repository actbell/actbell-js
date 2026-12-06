import type { HttpClient, RequestOptions } from '../http.js';
import type { Comment, Page, Task, TaskCreate, TaskListParams, TaskUpdate, TimelineEntry, ListParams } from '../types.js';

const enc = encodeURIComponent;

export interface TaskUpdateOptions extends RequestOptions {
  /** The task's `etag`. The update fails with 412 if someone changed the task first. */
  ifMatch?: string;
}

export class Tasks {
  constructor(private readonly http: HttpClient, private readonly defaultProjectId?: string) {}

  /** Create a task. Needs scope `tasks:write`. `project_id` falls back to the client's `projectId`. */
  create(params: Omit<TaskCreate, 'project_id'> & { project_id?: string }, options?: RequestOptions): Promise<Task> {
    const project_id = params.project_id ?? this.defaultProjectId;
    if (!project_id) throw new TypeError('project_id is required (or set projectId / ACTBELL_PROJECT_ID)');
    return this.http.request({ method: 'POST', path: '/tasks', body: { ...params, project_id }, options });
  }

  /** One page of tasks. Use `iterate()` to walk every page. */
  list(params: TaskListParams = {}, options?: RequestOptions): Promise<Page<Task>> {
    return this.http.request({ method: 'GET', path: '/tasks', query: { ...params }, options });
  }

  /** Async iterator over every matching task, following `next_cursor`. */
  async *iterate(params: TaskListParams = {}, options?: RequestOptions): AsyncGenerator<Task> {
    let cursor = params.cursor;
    do {
      const page = await this.list({ ...params, cursor }, options);
      yield* page.data;
      cursor = page.has_more && page.next_cursor ? page.next_cursor : undefined;
    } while (cursor);
  }

  get(taskId: string, options?: RequestOptions): Promise<Task> {
    return this.http.request({ method: 'GET', path: `/tasks/${enc(taskId)}`, options });
  }

  /** Change only the fields you send (JSON Merge Patch). */
  update(taskId: string, patch: TaskUpdate, options: TaskUpdateOptions = {}): Promise<Task> {
    const { ifMatch, ...rest } = options;
    const headers = ifMatch ? { ...rest.headers, 'if-match': ifMatch } : rest.headers;
    return this.http.request({
      method: 'PATCH',
      path: `/tasks/${enc(taskId)}`,
      body: patch,
      // The spec accepts application/merge-patch+json and application/json with the same meaning;
      // plain JSON is the one every server build parses.
      options: { ...rest, headers },
    });
  }

  /** Shortcut for `update(id, { status: 'acknowledged' })`. */
  acknowledge(taskId: string, options?: TaskUpdateOptions): Promise<Task> {
    return this.update(taskId, { status: 'acknowledged' }, options);
  }

  /** Shortcut for `update(id, { status: 'resolved', resolution_note })`. */
  resolve(taskId: string, resolutionNote?: string, options?: TaskUpdateOptions): Promise<Task> {
    return this.update(taskId, resolutionNote ? { status: 'resolved', resolution_note: resolutionNote } : { status: 'resolved' }, options);
  }

  /** Sets the task to `cancelled`; history is kept. */
  async cancel(taskId: string, options?: RequestOptions): Promise<void> {
    await this.http.request({ method: 'DELETE', path: `/tasks/${enc(taskId)}`, options });
  }

  listComments(taskId: string, params: ListParams = {}, options?: RequestOptions): Promise<Page<Comment>> {
    return this.http.request({ method: 'GET', path: `/tasks/${enc(taskId)}/comments`, query: { ...params }, options });
  }

  /** Post a message to the task chat as the integration. Needs scope `comments:write`. */
  addComment(taskId: string, text: string, options?: RequestOptions): Promise<Comment> {
    return this.http.request({ method: 'POST', path: `/tasks/${enc(taskId)}/comments`, body: { text }, options });
  }

  timeline(taskId: string, options?: RequestOptions): Promise<{ data: TimelineEntry[] }> {
    return this.http.request({ method: 'GET', path: `/tasks/${enc(taskId)}/timeline`, options });
  }
}
