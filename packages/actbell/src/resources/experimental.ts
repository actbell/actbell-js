import type { RawRequest, RequestOptions } from '../http.js';
import type {
  Board, BoardActionResult, BoardCreate, BoardData, BoardDoc, BoardValidation, Department, Template, TemplateInput,
} from '../types.js';

const enc = encodeURIComponent;

/** Sends one request; `path` is relative to the API surface (`/v1` for API keys, `/app/v1` for people). */
export type Requester = <T>(req: Omit<RawRequest, 'noAuth'>) => Promise<T>;

const withIfMatch = (options: RequestOptions | undefined, ifMatch: string | number | undefined): RequestOptions | undefined =>
  ifMatch === undefined ? options : { ...options, headers: { ...options?.headers, 'if-match': `"${ifMatch}"` } };

/**
 * Task types (templates). A template with a project is a แบบงาน of that project/department;
 * one without (`project_id: null`) is a library template to copy. Everyone reads; writing needs
 * scope `templates:write` (API key) or role manager and up (people).
 */
export class Templates {
  constructor(private readonly req: Requester) {}

  /** `library: true` = only library templates (project_id null). */
  list(params: { project_id?: string; department_id?: string; library?: boolean } = {}, options?: RequestOptions): Promise<{ data: Template[] }> {
    const { library, ...rest } = params;
    return this.req({ method: 'GET', path: '/templates', query: { ...rest, library: library ? 1 : undefined }, options });
  }

  /** By id (`tpl_...`) or key. */
  get(idOrKey: string, options?: RequestOptions): Promise<Template> {
    return this.req({ method: 'GET', path: `/templates/${enc(idOrKey)}`, options });
  }

  create(template: TemplateInput, options?: RequestOptions): Promise<Template> {
    return this.req({ method: 'POST', path: '/templates', body: template, options });
  }

  /** Copy (e.g. a library template) into a project/department as a new task type. */
  copy(idOrKey: string, target: { project_id: string; department_id?: string; name?: string; key?: string }, options?: RequestOptions): Promise<Template> {
    return this.req({ method: 'POST', path: `/templates/${enc(idOrKey)}/copy`, body: target, options });
  }

  /**
   * Full replace (department_id and fields are kept when left out). Pass `ifMatch` = the version
   * you read to get a 409 `version_conflict` instead of overwriting someone else's change.
   */
  update(idOrKey: string, template: TemplateInput, opts: { ifMatch?: string | number } & RequestOptions = {}): Promise<Template> {
    const { ifMatch, ...options } = opts;
    return this.req({ method: 'PUT', path: `/templates/${enc(idOrKey)}`, body: template, options: withIfMatch(options, ifMatch) });
  }

  delete(idOrKey: string, options?: RequestOptions): Promise<void> {
    return this.req({ method: 'DELETE', path: `/templates/${enc(idOrKey)}`, options });
  }
}

/**
 * Departments (แผนก) of a project. Every project has a default one. Tasks without an assignee go
 * to the department (on-call, else leads, else members). Writes are people-only (managers and up).
 */
export class Departments {
  constructor(private readonly req: Requester) {}

  list(projectId: string, options?: RequestOptions): Promise<{ data: Department[] }> {
    return this.req({ method: 'GET', path: `/projects/${enc(projectId)}/departments`, options });
  }

  create(projectId: string, params: { name: string; sort?: number }, options?: RequestOptions): Promise<Department> {
    return this.req({ method: 'POST', path: `/projects/${enc(projectId)}/departments`, body: params, options });
  }

  update(departmentId: string, patch: { name?: string; sort?: number; oncall_schedule_id?: string | null }, options?: RequestOptions): Promise<Department> {
    return this.req({ method: 'PATCH', path: `/departments/${enc(departmentId)}`, body: patch, options });
  }

  /** Its task types and tasks move to the project's default department. The default one cannot be deleted. */
  delete(departmentId: string, options?: RequestOptions): Promise<void> {
    return this.req({ method: 'DELETE', path: `/departments/${enc(departmentId)}`, options });
  }

  /** Full replace of the member list. */
  setMembers(departmentId: string, members: { user_id: string; role?: 'lead' | 'member' }[], options?: RequestOptions): Promise<Department> {
    return this.req({ method: 'PUT', path: `/departments/${enc(departmentId)}/members`, body: { members }, options });
  }
}

/**
 * Boards: one kind ("board") that mixes buttons/forms, live machine values and task queries.
 * Every write runs the board validator: unknown or unsafe parts are dropped and listed in
 * `sanitize_report`; use `validate()` first to see that list without saving anything.
 */
export class Boards {
  constructor(private readonly req: Requester) {}

  list(params: { project_id?: string } = {}, options?: RequestOptions): Promise<{ data: Board[] }> {
    return this.req({ method: 'GET', path: '/boards', query: { ...params }, options });
  }

  get(boardId: string, options?: RequestOptions): Promise<Board> {
    return this.req({ method: 'GET', path: `/boards/${enc(boardId)}`, options });
  }

  create(board: BoardCreate, options?: RequestOptions): Promise<Board> {
    return this.req({ method: 'POST', path: '/boards', body: board, options });
  }

  /** Replaces the board's doc. `ifMatch` = version you read → 409 `version_conflict` on a lost update. */
  update(boardId: string, board: BoardCreate, opts: { ifMatch?: string | number } & RequestOptions = {}): Promise<Board> {
    const { ifMatch, ...options } = opts;
    return this.req({ method: 'PUT', path: `/boards/${enc(boardId)}`, body: board, options: withIfMatch(options, ifMatch) });
  }

  /** Templates that open this board get `board_id: null`. */
  delete(boardId: string, options?: RequestOptions): Promise<void> {
    return this.req({ method: 'DELETE', path: `/boards/${enc(boardId)}`, options });
  }

  /** Check a board without saving: the cleaned doc, what would be removed and why (Thai `summary`). */
  validate(doc: BoardDoc | unknown, options?: RequestOptions): Promise<BoardValidation> {
    return this.req({ method: 'POST', path: '/boards/validate', body: { doc }, options });
  }

  /** What the board shows now: machine values and the result of each task query. */
  data(boardId: string, options?: RequestOptions): Promise<BoardData> {
    return this.req({ method: 'GET', path: `/boards/${enc(boardId)}/data`, options });
  }

  /** Write machine values (`{ line3: { temp: 72 } }` or dotted keys; null removes). */
  pushData(boardId: string, values: Record<string, unknown>, opts: { replace?: boolean } & RequestOptions = {}): Promise<BoardData> {
    const { replace, ...options } = opts;
    return this.req({ method: 'POST', path: `/boards/${enc(boardId)}/data`, body: { values, replace }, options });
  }

  /** People only (`ActBellUser`): press a button / submit a form. A create_task button makes the task on the server. */
  press(boardId: string, params: { widget_id: string; inputs?: Record<string, unknown>; value?: unknown; verification?: 'none' | 'pin' | 'biometric' }, options?: RequestOptions): Promise<BoardActionResult> {
    return this.req({ method: 'POST', path: `/boards/${enc(boardId)}/actions`, body: params, options });
  }

  /** People only, managers: make a starter board for a project (count tiles, one button per task type, list of open work). */
  createDefault(projectId: string, options?: RequestOptions): Promise<Board> {
    return this.req({ method: 'POST', path: `/projects/${enc(projectId)}/default-board`, options });
  }
}
