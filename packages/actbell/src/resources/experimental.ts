import type { RawRequest, RequestOptions } from '../http.js';
import type {
  Board, BoardCreate, BoardKind, BoardValidation, Template, TemplateInput,
} from '../types.js';

const enc = encodeURIComponent;

/** Sends one request; `path` is relative to the API surface (`/v1` for API keys, `/app/v1` for people). */
export type Requester = <T>(req: Omit<RawRequest, 'noAuth'>) => Promise<T>;

const withIfMatch = (options: RequestOptions | undefined, ifMatch: string | number | undefined): RequestOptions | undefined =>
  ifMatch === undefined ? options : { ...options, headers: { ...options?.headers, 'if-match': `"${ifMatch}"` } };

/**
 * Task templates: a template fills title, description, priority, questions and escalation of new
 * tasks (`create task` with `type` = template id or key). Reading is open to everyone; writing
 * needs scope `templates:write` (API key) or role manager and up (people).
 */
export class Templates {
  constructor(private readonly req: Requester) {}

  /** Org-wide templates, plus that project's when `project_id` is given. */
  list(params: { project_id?: string } = {}, options?: RequestOptions): Promise<{ data: Template[] }> {
    return this.req({ method: 'GET', path: '/templates', query: { ...params }, options });
  }

  /** By id (`tpl_...`) or key. */
  get(idOrKey: string, options?: RequestOptions): Promise<Template> {
    return this.req({ method: 'GET', path: `/templates/${enc(idOrKey)}`, options });
  }

  create(template: TemplateInput, options?: RequestOptions): Promise<Template> {
    return this.req({ method: 'POST', path: '/templates', body: template, options });
  }

  /**
   * Full replace (fields left out go back to their defaults). Pass `ifMatch` = the version you read
   * to get a 409 `version_conflict` instead of overwriting someone else's change.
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
 * Action Boards (no-code mini apps: buttons, toggles, forms) and dashboards (read-only). Every
 * write runs the board validator: unknown or unsafe parts are dropped and listed in
 * `sanitize_report`; use `validate()` first to see that list without saving anything.
 */
export class Boards {
  constructor(private readonly req: Requester) {}

  list(params: { kind?: BoardKind; project_id?: string } = {}, options?: RequestOptions): Promise<{ data: Board[] }> {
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
  validate(doc: unknown, kind?: BoardKind, options?: RequestOptions): Promise<BoardValidation> {
    return this.req({ method: 'POST', path: '/boards/validate', body: { doc, kind }, options });
  }
}
