import type { HttpClient, RequestOptions } from '../http.js';
import type { ListParams, Member, Page, Project, ProjectDetail } from '../types.js';

const enc = encodeURIComponent;

export class Projects {
  constructor(private readonly http: HttpClient) {}

  list(params: ListParams = {}, options?: RequestOptions): Promise<Page<Project>> {
    return this.http.request({ method: 'GET', path: '/projects', query: { ...params }, options });
  }

  get(projectId: string, options?: RequestOptions): Promise<ProjectDetail> {
    return this.http.request({ method: 'GET', path: `/projects/${enc(projectId)}`, options });
  }

  /** People you can assign tasks to. Needs scope `members:read`. */
  listMembers(projectId: string, params: ListParams & { q?: string } = {}, options?: RequestOptions): Promise<Page<Member>> {
    return this.http.request({ method: 'GET', path: `/projects/${enc(projectId)}/members`, query: { ...params }, options });
  }
}
