import { randomId, type HttpClient, type RequestOptions } from '../http.js';
import type { AlertAccepted, AlertEvent } from '../types.js';

export type TriggerParams = Omit<AlertEvent, 'event_action' | 'project_id' | 'dedup_key' | 'title'> & {
  title: string;
  project_id?: string;
  /** Same key while the task is open = no new task, `occurrence_count` goes up. Random when left out. */
  dedup_key?: string;
};

export type CloseParams = { dedup_key: string; project_id?: string; note?: string; occurred_at?: string };

export class Alerts {
  constructor(private readonly http: HttpClient, private readonly defaultProjectId?: string) {}

  /** Low-level: send any alert event (`trigger`, `acknowledge`, `resolve`). Needs scope `alerts:write`. */
  send(event: Omit<AlertEvent, 'project_id'> & { project_id?: string }, options?: RequestOptions): Promise<AlertAccepted> {
    const project_id = event.project_id ?? this.defaultProjectId;
    if (!project_id) throw new TypeError('project_id is required (or set projectId / ACTBELL_PROJECT_ID)');
    return this.http.request({ method: 'POST', path: '/alerts', body: { ...event, project_id }, options });
  }

  /** Open (or re-fire) an alert. */
  trigger(params: TriggerParams, options?: RequestOptions): Promise<AlertAccepted> {
    return this.send({ ...params, event_action: 'trigger', dedup_key: params.dedup_key ?? randomId() }, options);
  }

  /** Close the task bound to `dedup_key` (for example: the machine is back to normal). */
  resolve(params: CloseParams, options?: RequestOptions): Promise<AlertAccepted> {
    return this.send({ ...params, event_action: 'resolve' }, options);
  }

  /** Mark the alert as acknowledged by the source system. */
  acknowledge(params: CloseParams, options?: RequestOptions): Promise<AlertAccepted> {
    return this.send({ ...params, event_action: 'acknowledge' }, options);
  }
}
