import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ActBell, Priority, WebhookEndpointCreate } from 'actbell';
import { z } from 'zod';
import {
  AssigneeSchema, DESTRUCTIVE, EXPERIMENTAL_404, JsonObject, PriorityEnum, READ, SERVER_INSTRUCTIONS, StatusEnum, ToolInputError, WRITE,
  guards, permissionOf, registerWorkPrompt, run, type McpConfig,
} from './common.js';
import { VERSION } from './version.js';

export { configFromEnv, type McpConfig, type Permission } from './common.js';

/** Build the MCP server around an ActBell client. Exported for tests and embedding. */
export function createServer(client: ActBell, config: McpConfig = {}): McpServer {
  const permission = permissionOf(config);
  const server = new McpServer({ name: 'actbell', version: VERSION }, { instructions: SERVER_INSTRUCTIONS });
  const { project, checkPriority } = guards(config, client.projectId);
  const checkTaskProject = async (taskId: string) => {
    if (!config.allowedProjects) return;
    const t = await client.tasks.get(taskId);
    project(t.project_id);
  };
  registerWorkPrompt(server);

  // ---------------- read tools
  server.registerTool(
    'whoami',
    { title: 'Who am I', description: 'Show the API key name, organization, mode (live/test), scopes and allowed projects.', inputSchema: {}, annotations: READ },
    run(async () => client.me()),
  );

  server.registerTool(
    'list_projects',
    { title: 'List projects', description: 'List projects the key can access (id, name, kind, timezone).', inputSchema: {}, annotations: READ },
    run(async () => {
      const page = await client.projects.list({ limit: 100 });
      return config.allowedProjects ? { ...page, data: page.data.filter((p) => config.allowedProjects!.includes(p.id)) } : page;
    }),
  );

  server.registerTool(
    'get_project',
    {
      title: 'Get project',
      description: 'Project details: task types, custom fields, escalation policies.',
      inputSchema: { project_id: z.string().optional() },
      annotations: READ,
    },
    run(async (a: { project_id?: string }) => client.projects.get(project(a.project_id))),
  );

  server.registerTool(
    'list_members',
    {
      title: 'List members',
      description: 'People in a project who can be assigned tasks (user_id, external_id, name, role, teams).',
      inputSchema: { project_id: z.string().optional(), q: z.string().optional().describe('Search by name') },
      annotations: READ,
    },
    run(async (a: { project_id?: string; q?: string }) => client.projects.listMembers(project(a.project_id), { q: a.q, limit: 100 })),
  );

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      description: 'Search tasks. Defaults to unfinished tasks in the default project.',
      inputSchema: {
        project_id: z.string().optional(),
        status: z.array(StatusEnum).optional().describe('Default: open, acknowledged, in_progress, waiting'),
        priority: PriorityEnum.optional(),
        assignee: z.string().optional().describe('user_id or external_id'),
        tag: z.string().optional(),
        source_ref: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().optional(),
      },
      annotations: READ,
    },
    run(async (a: { project_id?: string; status?: z.infer<typeof StatusEnum>[]; priority?: Priority; assignee?: string; tag?: string; source_ref?: string; limit?: number; cursor?: string }) => {
      const page = await client.tasks.list({
        ...a,
        project_id: a.project_id || config.allowedProjects || config.defaultProjectId ? project(a.project_id) : undefined,
        status: a.status ?? ['open', 'acknowledged', 'in_progress', 'waiting'],
        limit: a.limit ?? 25,
      });
      return {
        has_more: page.has_more,
        next_cursor: page.next_cursor,
        data: page.data.map((t) => ({
          id: t.id, number: t.number, title: t.title, status: t.status, priority: t.priority,
          assignees: t.assignees?.map((x) => x.name), due_at: t.due_at, dedup_key: t.dedup_key, updated_at: t.updated_at,
        })),
      };
    }),
  );

  server.registerTool(
    'get_task',
    { title: 'Get task', description: 'Full task with status, assignees, fields, actions, app link, comments and timeline.', inputSchema: { task_id: z.string() }, annotations: READ },
    run(async (a: { task_id: string }) => {
      const t = await client.tasks.get(a.task_id);
      project(t.project_id);
      const [comments, timeline] = await Promise.all([
        client.tasks.listComments(a.task_id, { limit: 50 }).catch(() => ({ data: [] })),
        client.tasks.timeline(a.task_id).catch(() => ({ data: [] })),
      ]);
      return { ...t, comments: comments.data, timeline: timeline.data };
    }),
  );

  server.registerTool(
    'get_task_timeline',
    { title: 'Task timeline', description: 'Everything that happened to a task: notified, acknowledged, escalated, calls, comments.', inputSchema: { task_id: z.string() }, annotations: READ },
    run(async (a: { task_id: string }) => {
      await checkTaskProject(a.task_id);
      return client.tasks.timeline(a.task_id);
    }),
  );

  server.registerTool(
    'list_templates',
    { title: 'List templates (experimental)', description: 'Task templates in the organization.', inputSchema: {}, annotations: READ },
    run(async () => client.templates.list(), EXPERIMENTAL_404),
  );

  server.registerTool(
    'list_boards',
    { title: 'List Action Boards (experimental)', description: 'Action Boards (no-code mini apps with buttons and forms).', inputSchema: {}, annotations: READ },
    run(async () => client.boards.list(), EXPERIMENTAL_404),
  );

  server.registerTool(
    'get_board',
    { title: 'Get Action Board (experimental)', description: 'One Action Board as JSON.', inputSchema: { board_id: z.string() }, annotations: READ },
    run(async (a: { board_id: string }) => client.boards.get(a.board_id), EXPERIMENTAL_404),
  );

  if (permission === 'read') return server;

  // ---------------- write tools
  server.registerTool(
    'send_alert',
    {
      title: 'Send alert',
      description:
        'Ring the right people in the ActBell app about an event. Repeats with the same dedup_key while open are merged ' +
        '(occurrence_count goes up). Returns task_id when known.',
      inputSchema: {
        title: z.string().min(1).max(200),
        description: z.string().max(10000).optional(),
        priority: PriorityEnum.optional().describe('critical = rings through DND (often disabled for agents); high; normal (default); low = silent'),
        dedup_key: z.string().max(255).optional().describe('Stable id of the problem, e.g. "line2/press-07/overheat". Random if omitted.'),
        project_id: z.string().optional(),
        tags: z.array(z.string().max(40)).max(20).optional(),
        fields: JsonObject.optional().describe('Custom field values, key → value'),
        assignees: z.array(AssigneeSchema).max(20).optional().describe('Default: project routing / escalation policy'),
      },
      annotations: WRITE,
    },
    run(async (a: { title: string; description?: string; priority?: Priority; dedup_key?: string; project_id?: string; tags?: string[]; fields?: Record<string, unknown>; assignees?: z.infer<typeof AssigneeSchema>[] }) =>
      client.alerts.trigger({
        title: a.title,
        description: a.description,
        priority: checkPriority(a.priority),
        dedup_key: a.dedup_key,
        project_id: project(a.project_id),
        tags: a.tags,
        fields: a.fields,
        route: a.assignees ? { assignees: a.assignees as never } : undefined,
        source: { system: 'mcp' },
      }),
    ),
  );

  server.registerTool(
    'resolve_alert',
    {
      title: 'Resolve alert',
      description: 'Close the task bound to a dedup_key (the problem is fixed). Stops escalation.',
      inputSchema: { dedup_key: z.string(), note: z.string().optional(), project_id: z.string().optional() },
      annotations: { ...WRITE, idempotentHint: true },
    },
    run(async (a: { dedup_key: string; note?: string; project_id?: string }) =>
      client.alerts.resolve({ dedup_key: a.dedup_key, note: a.note, project_id: project(a.project_id) }),
    ),
  );

  server.registerTool(
    'create_task',
    {
      title: 'Create task',
      description: 'Assign work to people. The app notifies and chases them by priority until they acknowledge.',
      inputSchema: {
        title: z.string().min(1).max(200),
        description: z.string().max(10000).optional(),
        priority: PriorityEnum.optional(),
        assignees: z.array(AssigneeSchema).max(20).optional(),
        due_at: z.string().optional().describe('RFC 3339, e.g. 2026-12-08T17:00:00+07:00'),
        type: z.string().optional().describe('Task type key from get_project'),
        tags: z.array(z.string().max(40)).max(20).optional(),
        fields: JsonObject.optional(),
        project_id: z.string().optional(),
        source_ref: z.string().max(255).optional().describe('Your own reference id, searchable later'),
      },
      annotations: WRITE,
    },
    run(async (a: { title: string; description?: string; priority?: Priority; assignees?: z.infer<typeof AssigneeSchema>[]; due_at?: string; type?: string; tags?: string[]; fields?: Record<string, unknown>; project_id?: string; source_ref?: string }) => {
      const t = await client.tasks.create({
        project_id: project(a.project_id),
        title: a.title,
        description: a.description,
        priority: checkPriority(a.priority),
        assignees: a.assignees as never,
        due_at: a.due_at,
        type: a.type,
        tags: a.tags,
        fields: a.fields,
        source: { system: 'mcp', ref: a.source_ref },
      });
      return { id: t.id, number: t.number, status: t.status, priority: t.priority, app_url: t.app_url };
    }),
  );

  server.registerTool(
    'update_task',
    {
      title: 'Update task',
      description: 'Change status, priority, assignees, due date, title or fields. Send only what changes.',
      inputSchema: {
        task_id: z.string(),
        status: StatusEnum.optional(),
        priority: PriorityEnum.optional(),
        title: z.string().max(200).optional(),
        description: z.string().optional(),
        assignees: z.array(AssigneeSchema).optional(),
        due_at: z.string().nullable().optional(),
        tags: z.array(z.string()).optional(),
        fields: JsonObject.optional(),
        resolution_note: z.string().max(2000).optional(),
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    run(async ({ task_id, ...patch }: { task_id: string; priority?: Priority; [k: string]: unknown }) => {
      checkPriority(patch.priority);
      await checkTaskProject(task_id);
      const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      if (!Object.keys(clean).length) throw new ToolInputError('Nothing to update: give at least one field.');
      const t = await client.tasks.update(task_id, clean);
      return { id: t.id, status: t.status, priority: t.priority, updated_at: t.updated_at };
    }),
  );

  server.registerTool(
    'add_comment',
    {
      title: 'Comment on task',
      description: 'Post a message in the task chat (shown as the integration).',
      inputSchema: { task_id: z.string(), text: z.string().min(1).max(4000) },
      annotations: WRITE,
    },
    run(async (a: { task_id: string; text: string }) => {
      await checkTaskProject(a.task_id);
      return client.tasks.addComment(a.task_id, a.text);
    }),
  );

  server.registerTool(
    'create_template',
    {
      title: 'Create template (experimental)',
      description:
        'Create a task template (version 1). The server validates it and returns a list of errors to fix if it is invalid. ' +
        'Never put secrets, API keys or internal URLs in a template; connectors are referenced by name like {{connector:erp}}.',
      inputSchema: {
        key: z.string().regex(/^[a-z0-9_]{1,60}$/).describe('Stable id, e.g. machine_down'),
        name: z.string().min(1).max(100),
        description: z.string().max(1000).optional(),
        definition: JsonObject.describe('Template body: fields, actions, default priority, screen layout'),
      },
      annotations: WRITE,
    },
    run(async (a: { key: string; name: string; description?: string; definition: Record<string, unknown> }) =>
      client.templates.create({ ...a.definition, key: a.key, name: a.name, description: a.description }),
      EXPERIMENTAL_404,
    ),
  );

  server.registerTool(
    'publish_template_version',
    {
      title: 'Publish template version (experimental)',
      description: 'Save a new version of a template. Existing tasks keep their version.',
      inputSchema: { key: z.string(), name: z.string(), description: z.string().optional(), definition: JsonObject },
      annotations: WRITE,
    },
    run(async (a: { key: string; name: string; description?: string; definition: Record<string, unknown> }) =>
      client.templates.publishVersion(a.key, { ...a.definition, key: a.key, name: a.name, description: a.description }),
      EXPERIMENTAL_404,
    ),
  );

  server.registerTool(
    'create_board',
    {
      title: 'Create Action Board (experimental)',
      description:
        'Create an Action Board: a no-code mini app in ActBell with buttons, toggles, selects and forms. Each Submit ' +
        'creates an Action Task. The server strips unknown fields and rejects unsafe content (non-https links, scripts, ' +
        'secrets) with a list of errors. No user JavaScript or HTML is allowed.',
      inputSchema: {
        name: z.string().min(1).max(100),
        project_id: z.string().optional(),
        mode: z.enum(['action', 'view']).optional(),
        board: JsonObject.describe('Board JSON (widgets, layout, bindings)'),
      },
      annotations: WRITE,
    },
    run(async (a: { name: string; project_id?: string; mode?: 'action' | 'view'; board: Record<string, unknown> }) =>
      client.boards.create({ ...a.board, name: a.name, mode: a.mode, project_id: project(a.project_id) }),
      EXPERIMENTAL_404,
    ),
  );

  if (permission !== 'admin') return server;

  // ---------------- admin tools (webhook settings; needs scope webhooks:manage)
  server.registerTool(
    'list_webhooks',
    { title: 'List webhooks', description: 'Webhook endpoints that receive ActBell events.', inputSchema: {}, annotations: READ },
    run(async () => client.webhooks.list()),
  );

  server.registerTool(
    'create_webhook',
    {
      title: 'Create webhook',
      description: 'Send ActBell events (task.created, task.resolved, task.action_triggered, call.completed, ...) to an HTTPS URL. Returns the signing secret once: store it in the receiving system, never paste it in chat.',
      inputSchema: {
        url: z.string().url(),
        events: z.array(z.enum(['*', 'task.created', 'task.updated', 'task.acknowledged', 'task.escalated', 'task.resolved', 'task.action_triggered', 'comment.created', 'call.completed'])).min(1),
        description: z.string().max(200).optional(),
        project_ids: z.array(z.string()).optional(),
      },
      annotations: WRITE,
    },
    run(async (a: { url: string; events: WebhookEndpointCreate['events']; description?: string; project_ids?: string[] }) => {
      a.project_ids?.forEach((p) => project(p));
      if (config.allowedProjects && !a.project_ids?.length) throw new ToolInputError(`Set project_ids (allowed: ${config.allowedProjects.join(', ')})`);
      return client.webhooks.create(a);
    }),
  );

  server.registerTool(
    'delete_webhook',
    { title: 'Delete webhook', description: 'Stop sending events to this endpoint.', inputSchema: { webhook_id: z.string() }, annotations: DESTRUCTIVE },
    run(async (a: { webhook_id: string }) => client.webhooks.delete(a.webhook_id)),
  );

  server.registerTool(
    'test_webhook',
    { title: 'Test webhook', description: 'Send a ping event now and show the delivery result.', inputSchema: { webhook_id: z.string() }, annotations: WRITE },
    run(async (a: { webhook_id: string }) => client.webhooks.test(a.webhook_id)),
  );

  return server;
}
