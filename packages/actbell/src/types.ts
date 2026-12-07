/**
 * Types for the ActBell public API v1 (docs/openapi.yaml, version 1.0.0).
 * Field names follow the wire format (snake_case) so payloads can be copied
 * between the docs, curl examples and code without renaming.
 */

/** `critical` rings the app (VoIP) and bypasses Do Not Disturb; `high` loud push with repeats; `normal` push; `low` silent. */
export type Priority = 'critical' | 'high' | 'normal' | 'low';
export type TaskStatus = 'open' | 'acknowledged' | 'in_progress' | 'waiting' | 'resolved' | 'cancelled';

export interface Page<T> {
  data: T[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface ListParams {
  limit?: number;
  cursor?: string;
}

export interface KeyInfo {
  key_id: string;
  name: string;
  mode: 'live' | 'test';
  org: { id: string; name: string };
  /** Empty = every project in the org. */
  project_ids: string[];
  scopes: string[];
  rate_limit: { per_minute: number; burst: number };
  api_version: string;
}

export interface Project {
  id: string;
  name: string;
  kind: 'sales' | 'factory' | 'general';
  timezone: string;
  created_at: string;
}

export interface ProjectDetail extends Project {
  task_types?: { key: string; name: string; default_priority?: Priority; screen_template_id?: string }[];
  custom_fields?: { key: string; label: string; type: 'text' | 'number' | 'boolean' | 'date' | 'select' | 'url'; options?: string[] }[];
  escalation_policies?: { id: string; name: string }[];
  retention_days?: number;
}

export interface Member {
  user_id: string;
  external_id: string | null;
  name: string;
  role: 'owner' | 'admin' | 'manager' | 'member';
  teams: string[];
  on_duty: boolean | null;
}

/** Exactly one of the identifiers. */
export type Assignee =
  | { user_id: string }
  | { external_id: string }
  | { team_id: string }
  | { email: string };

export interface Source {
  system?: string;
  ref?: string;
  url?: string;
}

export type AttachmentRef = (
  | { attachment_id: string }
  | { url: string }
  | { data_base64: string; content_type: string }
) & { filename?: string; caption?: string; sensitive?: boolean; content_type?: string };

export interface Attachment {
  id: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  sensitive: boolean;
  caption: string | null;
  download_url: string;
  download_url_expires_at: string;
  created_at: string;
}

export type ActionType = 'acknowledge' | 'resolve' | 'set_status' | 'callback' | 'open_url' | 'call_user' | 'form';

export interface ActionInput {
  key: string;
  label: string;
  type: 'text' | 'number' | 'select' | 'photo';
  options?: string[];
  required?: boolean;
}

export interface Action {
  /** `^[a-z0-9_]{1,40}$` */
  id: string;
  /** Max 30 characters. */
  label: string;
  type: ActionType;
  style?: 'primary' | 'default' | 'danger';
  status?: TaskStatus;
  url?: string;
  user_id?: string;
  confirm?: string;
  require_comment?: boolean;
  inputs?: ActionInput[];
  visible_when?: TaskStatus[];
}

export interface AiCall {
  enabled?: boolean;
  schedule_at?: string;
  questions?: string[];
  voice?: 'th-female-1' | 'th-male-1';
  retry?: { max_attempts?: number; interval_minutes?: number };
}

export interface TaskCreate {
  project_id: string;
  title: string;
  type?: string;
  description?: string;
  priority?: Priority;
  assignees?: Assignee[];
  escalation_policy_id?: string;
  due_at?: string;
  tags?: string[];
  fields?: Record<string, unknown>;
  attachments?: AttachmentRef[];
  actions?: Action[];
  source?: Source;
  ai_call?: AiCall;
  /** `false` creates the task silently. */
  notify?: boolean;
  /** Your own data; not shown in the app, echoed in webhooks. */
  metadata?: Record<string, string>;
}

export interface TaskUpdate {
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: Priority;
  assignees?: Assignee[];
  due_at?: string | null;
  tags?: string[];
  fields?: Record<string, unknown>;
  actions?: Action[];
  /** `null` removes a key (JSON Merge Patch). */
  metadata?: Record<string, string | null>;
  resolution_note?: string;
}

export interface Actor {
  kind: string;
  id: string | null;
  name?: string | null;
}

export interface Task {
  id: string;
  object: 'task';
  project_id: string;
  type: string | null;
  number: number;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: Priority;
  assignees: { user_id: string; name: string; external_id: string | null }[];
  tags: string[];
  fields: Record<string, unknown>;
  attachments: Attachment[];
  actions: Action[];
  source?: Source;
  dedup_key: string | null;
  occurrence_count: number;
  ai_call?: AiCall;
  metadata: Record<string, string>;
  due_at: string | null;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  created_by: { kind: 'user' | 'api_key' | 'ingest_token' | 'ai'; id: string };
  created_at: string;
  updated_at: string;
  etag: string;
  app_url: string;
}

export interface TaskListParams extends ListParams {
  project_id?: string;
  /** One status or several (sent comma separated). */
  status?: TaskStatus | TaskStatus[];
  priority?: Priority;
  assignee?: string;
  source_ref?: string;
  tag?: string;
  updated_since?: string | Date;
}

export interface Comment {
  id: string;
  task_id: string;
  author: { kind: 'user' | 'integration' | 'ai' | 'system'; id: string | null; name: string | null };
  text: string;
  attachments: Attachment[];
  created_at: string;
}

export interface TimelineEntry {
  id: string;
  kind: string;
  actor: Actor;
  detail: Record<string, unknown>;
  at: string;
}

export type AlertAction = 'trigger' | 'acknowledge' | 'resolve';

export interface AlertEvent {
  project_id: string;
  event_action: AlertAction;
  /** Same key while a task is open = one task, `occurrence_count` goes up. */
  dedup_key: string;
  /** Required for `trigger`. */
  title?: string;
  description?: string;
  priority?: Priority;
  type?: string;
  fields?: Record<string, unknown>;
  tags?: string[];
  attachments?: AttachmentRef[];
  actions?: Action[];
  source?: Source;
  route?: { assignees?: Assignee[]; escalation_policy_id?: string };
  occurred_at?: string;
  note?: string;
  reopen_window_minutes?: number;
}

export interface AlertAccepted {
  status: 'accepted';
  event_id: string;
  dedup_key: string;
  task_id: string | null;
  deduplicated: boolean;
}

export interface IngestMessage {
  title?: string;
  message?: string;
  priority?: Priority;
  /** Comma separated, or an array (joined for you). */
  tags?: string | string[];
  dedup_key?: string;
  action?: 'trigger' | 'resolve';
  image_url?: string;
  click_url?: string;
}

export type WebhookEventType =
  | 'task.created'
  | 'task.updated'
  | 'task.acknowledged'
  | 'task.escalated'
  | 'task.resolved'
  | 'task.action_triggered'
  | 'comment.created'
  | 'call.completed'
  | 'ping';

export interface WebhookEndpointCreate {
  /** Must be HTTPS and resolve to a public IP. */
  url: string;
  events: (WebhookEventType | '*')[];
  description?: string;
  project_ids?: string[];
  filter?: { priorities?: Priority[]; types?: string[]; tags?: string[] };
  enabled?: boolean;
}

export type WebhookEndpointUpdate = Partial<WebhookEndpointCreate>;

export interface WebhookEndpoint {
  id: string;
  url: string;
  description: string | null;
  events: string[];
  project_ids: string[];
  filter: Record<string, unknown>;
  enabled: boolean;
  disabled_reason: 'manual' | 'failing' | null;
  created_at: string;
}

export interface WebhookDelivery {
  id: string;
  webhook_id: string;
  event_id: string;
  event_type: string;
  status: 'succeeded' | 'failed' | 'pending';
  attempts: number;
  last_response_status: number | null;
  last_response_body: string | null;
  last_attempt_at: string | null;
  next_attempt_at: string | null;
  duration_ms: number | null;
}

// ---------------- Webhook event payloads

export interface EventEnvelope<T extends string = string, D = Record<string, unknown>> {
  /** Same as the `webhook-id` header; use it to de-duplicate. */
  id: string;
  type: T;
  api_version?: string;
  created_at: string;
  org_id?: string;
  project_id?: string;
  data: D;
}

export interface TaskEventData {
  task: Task;
  actor?: Actor;
  changes?: Record<string, { from: unknown; to: unknown }>;
}

export type TaskEvent = EventEnvelope<
  'task.created' | 'task.updated' | 'task.acknowledged' | 'task.escalated' | 'task.resolved',
  TaskEventData
>;

export type ActionTriggeredEvent = EventEnvelope<
  'task.action_triggered',
  {
    task: Task;
    action_id: string;
    user: { user_id: string; external_id: string | null; name: string };
    comment: string | null;
    inputs?: Record<string, unknown>;
    location: { lat: number; lng: number } | null;
  }
>;

export type CommentCreatedEvent = EventEnvelope<'comment.created', { task_id: string; comment: Comment }>;

export type CallCompletedEvent = EventEnvelope<
  'call.completed',
  {
    task_id: string;
    call_id: string;
    callee: { user_id: string; external_id: string | null; name: string };
    outcome: 'completed' | 'confirmed' | 'declined_confirmation' | 'no_answer' | 'busy' | 'failed';
    attempt: number;
    started_at: string;
    duration_seconds: number;
    answers?: { question: string; answer_text: string; confidence?: number }[];
    summary?: string;
    confirmed_by_callee?: boolean;
    transcript_url?: string;
    recording_attachment_id?: string | null;
  }
>;

export type PingEvent = EventEnvelope<'ping'>;

export type WebhookEvent = TaskEvent | ActionTriggeredEvent | CommentCreatedEvent | CallCompletedEvent | PingEvent;

/** What to return (HTTP 200) from a `task.action_triggered` webhook to show a message in the app. */
export interface ActionResponse {
  message?: string;
  message_style?: 'success' | 'info' | 'error';
  update?: TaskUpdate;
}

// ---------------- Templates and Action Boards (backend sprint 4)

export type TemplateEscalationAction = 'push' | 'ai_call' | 'notify_supervisor' | 'notify_oncall';

/** Body of create/update template (update is a full replace). */
export interface TemplateInput {
  name: string;
  /** Stable key, lowercase letters/digits/_ starting with a letter. Tasks can use it as `type`. */
  key?: string | null;
  /** Leave out for an org-wide template. */
  project_id?: string | null;
  /** Task title; may use `{{fields.x}}` from the task's fields. */
  title: string;
  description?: string | null;
  priority?: Priority;
  /** Up to 5 questions the assignee answers. */
  questions?: string[];
  /** Chase steps, e.g. [{after_minutes: 0, action: 'push'}, {after_minutes: 15, action: 'notify_supervisor'}]. */
  escalation?: { after_minutes: number; action: TemplateEscalationAction }[];
  /** Action Board opened from tasks of this template. */
  board_id?: string | null;
}

export interface Template extends Required<Omit<TemplateInput, 'key' | 'project_id' | 'description' | 'board_id'>> {
  id: string;
  object?: 'template';
  key: string | null;
  project_id: string | null;
  description: string | null;
  board_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export type BoardKind = 'action_board' | 'dashboard';

/** Board document (board-validator JSON). See the MCP tool `get_board_format` for the full format. */
export interface BoardDoc {
  kind?: BoardKind;
  schemaVersion?: 1;
  name?: string;
  description?: string;
  theme?: { primary?: string; background?: string; accent?: string; density?: 'compact' | 'comfortable' };
  widgets?: Record<string, unknown>[];
  [extra: string]: unknown;
}

export interface BoardCreate {
  doc: BoardDoc;
  kind?: BoardKind;
  project_id?: string | null;
}

export interface BoardSanitizeItem {
  path: string;
  code: string;
  message: string;
}

export interface Board {
  id: string;
  object?: 'board';
  kind: BoardKind;
  name: string;
  project_id: string | null;
  doc: BoardDoc;
  version: number;
  created_at: string;
  updated_at: string;
  /** On create/update: what the validator removed or changed. */
  sanitize_report?: BoardSanitizeItem[];
  [extra: string]: unknown;
}

export interface BoardValidation {
  /** false = cannot be saved at all (not JSON object, too large, ...). */
  ok: boolean;
  /** The cleaned doc that would be saved. */
  doc: BoardDoc | null;
  /** How many items were removed or changed. 0 = the doc is valid as written. */
  removed: number;
  report: BoardSanitizeItem[];
  /** Thai summary for people. */
  summary: string;
}
