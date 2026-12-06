import type { HttpClient, RequestOptions } from '../http.js';
import type { Board, BoardInput, Page, Template, TemplateInput } from '../types.js';

const enc = encodeURIComponent;

/**
 * @experimental Templates API (planned for backend sprint 4). Paths and shapes can change
 * in a minor release. The server validates every write and answers 422 with a list of errors.
 */
export class Templates {
  constructor(private readonly http: HttpClient) {}

  list(options?: RequestOptions): Promise<Page<Template>> {
    return this.http.request({ method: 'GET', path: '/templates', options });
  }

  /** Needs scope `templates:write`. Creates version 1. */
  create(template: TemplateInput, options?: RequestOptions): Promise<Template> {
    return this.http.request({ method: 'POST', path: '/templates', body: template, options });
  }

  /** Save a new version. Tasks created earlier keep their version. */
  publishVersion(key: string, template: TemplateInput, options?: RequestOptions): Promise<Template> {
    return this.http.request({ method: 'POST', path: `/templates/${enc(key)}/versions`, body: template, options });
  }
}

/** @experimental Action Boards API (planned for backend sprint 4). */
export class Boards {
  constructor(private readonly http: HttpClient) {}

  list(options?: RequestOptions): Promise<Page<Board>> {
    return this.http.request({ method: 'GET', path: '/boards', options });
  }

  get(boardId: string, options?: RequestOptions): Promise<Board> {
    return this.http.request({ method: 'GET', path: `/boards/${enc(boardId)}`, options });
  }

  /** Needs scope `boards:write`. */
  create(board: BoardInput, options?: RequestOptions): Promise<Board> {
    return this.http.request({ method: 'POST', path: '/boards', body: board, options });
  }
}
