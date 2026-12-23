/**
 * "Sign in as me" mode: the agent acts as one person, with that person's role (member, manager,
 * admin, owner), so it can do what that person can do in the ActBell app and web console.
 * Sign-in is approved on the person's phone (tap the 2-digit number); the phone can sign the agent
 * out at any time (Settings → Signed-in devices).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { API_KEY_SCOPES, AuthenticationError, type ActBellUser, type DeviceLoginStart, type Priority, type TaskStatus } from 'actbell';
import { z } from 'zod';
import {
  DESTRUCTIVE, JsonObject, PriorityEnum, READ, SERVER_INSTRUCTIONS, StatusEnum, ToolInputError, WRITE,
  guards, permissionOf, registerWorkPrompt, run, type McpConfig,
} from './common.js';
import { registerLibraryTools } from './library.js';
import { VERSION } from './version.js';

export interface UserModeOptions {
  /** Pre-filled email for sign_in. */
  email?: string;
  /** Shown on the phone's approval screen and in its session list. */
  deviceName?: string;
  /** Hosted (OAuth) mode: the client already holds the token, so no sign_in / sign_out tools. */
  remote?: boolean;
}

const RoleEnum = z.enum(['admin', 'manager', 'member', 'viewer']);
const TargetSchema = z
  .object({
    kind: z.enum(['assignees', 'user', 'team', 'on_call', 'manager_of_assignees']),
    user_id: z.string().optional(),
    team_id: z.string().optional(),
    schedule_id: z.string().optional(),
    level: z.number().int().min(0).max(5).optional(),
  })
  .describe('user needs user_id; team needs team_id; on_call needs schedule_id (+ level)');
const PolicySchema = {
  name: z.string().min(1).max(100),
  steps: z
    .array(z.object({ delay_s: z.number().int().min(0), targets: z.array(TargetSchema).min(1), channels: z.array(z.enum(['push', 'ai_call'])).optional() }))
    .min(1)
    .max(10)
    .describe('Step 1 usually delay_s 0 to assignees; later steps escalate to on-call or managers'),
  repeat_count: z.number().int().min(0).max(20).optional(),
  repeat_after_s: z.number().int().min(30).optional(),
  stop_on: z.enum(['acknowledged', 'resolved']).optional(),
};
const ScheduleSchema = {
  name: z.string().min(1).max(100),
  rotation: z.object({
    start: z.string().describe('RFC 3339 start of the first shift'),
    length_hours: z.number().positive(),
    users: z.array(z.string()).min(1).describe('user ids in rotation order'),
  }),
  overrides: z.array(z.object({ user_id: z.string(), start: z.string(), end: z.string() })).optional(),
};

const TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', json: 'application/json', mp4: 'video/mp4',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
function guessType(filename: string): string {
  return TYPES[filename.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

export function createUserServer(user: ActBellUser, config: McpConfig = {}, opts: UserModeOptions = {}): McpServer {
  const permission = permissionOf(config);
  const server = new McpServer(
    { name: 'actbell', version: VERSION },
    {
      instructions:
        SERVER_INSTRUCTIONS +
        ' You are signed in as a person: every change is recorded under their name.' +
        (opts.remote ? '' : ' If a tool says you are not signed in, call sign_in and ask the person to approve on their phone.'),
    },
  );
  const { project, checkPriority } = guards(config);
  registerWorkPrompt(server);

  let pending: { start: DeviceLoginStart; done: Promise<string>; result?: string } | undefined;

  const needProjectOf = async (taskId: string) => {
    if (!config.allowedProjects) return;
    const t = await user.getTask(taskId);
    project(t.project_id);
  };
  const filterProjects = <T extends { id?: unknown }>(rows: T[]) =>
    config.allowedProjects ? rows.filter((r) => config.allowedProjects!.includes(String(r.id))) : rows;

  if (!opts.remote) {
    // ---------------- sign-in
    server.registerTool(
      'sign_in',
      {
        title: 'Sign in as me',
        description:
          'Start signing in as the person. Returns a 2-digit number: tell the person to open ActBell on their phone and tap ' +
          'that number. Then call sign_in_status. Not needed if already signed in.',
        inputSchema: { email: z.string().email().optional().describe('The person\'s ActBell email') },
        annotations: { ...WRITE, idempotentHint: false },
      },
      run(async (a: { email?: string }) => {
        if (user.signedIn) {
          try {
            const me = await user.me();
            return { status: 'already_signed_in', user: me.user, org_id: me.org_id, role: me.role };
          } catch (e) {
            if (!(e instanceof AuthenticationError)) throw e;
          }
        }
        const email = a.email ?? opts.email;
        if (!email) throw new ToolInputError('Give the person\'s email (or set ACTBELL_USER_EMAIL).');
        const start = await user.deviceLoginStart(email, opts.deviceName ?? 'ActBell MCP (AI agent)');
        const deadline = Date.now() + start.expires_in * 1000;
        const entry: NonNullable<typeof pending> = {
          start,
          done: (async () => {
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, Math.max(1, start.poll_interval) * 1000));
              const p = await user.deviceLoginPoll(start);
              if (p.status !== 'pending') return p.status;
            }
            return 'expired';
          })().then(
            (r) => (entry.result = r),
            (e) => (entry.result = `error: ${(e as Error).message}`),
          ),
        };
        pending = entry;
        return {
          status: 'waiting_for_phone',
          match_code: start.match_code,
          expires_in_seconds: start.expires_in,
          tell_the_person: `Open ActBell on your phone and tap the number ${start.match_code} to let the AI agent sign in as you.`,
        };
      }),
    );

    server.registerTool(
      'sign_in_status',
      {
        title: 'Sign-in status',
        description: 'Wait up to 25 s for the phone approval started by sign_in. Returns approved, pending, denied or expired.',
        inputSchema: {},
        annotations: READ,
      },
      run(async () => {
        if (!pending) return user.signedIn ? { status: 'approved' } : { status: 'not_started' };
        const p = pending;
        await Promise.race([p.done, new Promise((r) => setTimeout(r, 25_000))]);
        if (!p.result) return { status: 'pending', match_code: p.start.match_code };
        pending = undefined;
        if (p.result !== 'approved') return { status: p.result };
        const me = await user.me();
        return { status: 'approved', user: me.user, orgs: me.orgs, org_id: me.org_id, role: me.role };
      }),
    );

    server.registerTool(
      'sign_out',
      { title: 'Sign out', description: 'End this agent\'s session.', inputSchema: {}, annotations: WRITE },
      run(async () => {
        await user.logout();
        return { status: 'signed_out' };
      }),
    );
  }

  // ---------------- read
  server.registerTool(
    'whoami',
    { title: 'Who am I', description: 'Signed-in person, their organizations and role in the current one.', inputSchema: {}, annotations: READ },
    run(async () => user.me()),
  );

  server.registerTool(
    'list_projects',
    { title: 'List projects', description: 'Projects you can see.', inputSchema: { include_archived: z.boolean().optional() }, annotations: READ },
    run(async (a: { include_archived?: boolean }) => {
      const r = await user.listProjects(a.include_archived);
      return { ...r, data: filterProjects(r.data) };
    }),
  );

  server.registerTool(
    'list_members',
    {
      title: 'List members',
      description: 'People in the organization, or in one project (user_id, name, email, role, external_id).',
      inputSchema: { project_id: z.string().optional() },
      annotations: READ,
    },
    run(async (a: { project_id?: string }) => user.listMembers(a.project_id ? project(a.project_id) : undefined)),
  );

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      description: 'Default: my unfinished tasks. assignee "any" = everything you can see; status "any" = every status.',
      inputSchema: {
        project_id: z.string().optional(),
        department_id: z.string().optional(),
        type: z.string().optional().describe('Task type key or tpl_ id'),
        q: z.string().optional().describe('Title contains, or #123 = task number'),
        assignee: z.string().optional().describe('"me" (default), "any", or a user_id'),
        status: z.union([z.literal('any'), z.array(StatusEnum)]).optional(),
        priority: PriorityEnum.optional(),
        tag: z.string().optional(),
        updated_since: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().optional(),
      },
      annotations: READ,
    },
    run(async (a: { project_id?: string; department_id?: string; type?: string; q?: string; assignee?: string; status?: 'any' | TaskStatus[]; priority?: Priority; tag?: string; updated_since?: string; limit?: number; cursor?: string }) => {
      const r = await user.listTasks({ ...a, project_id: a.project_id ? project(a.project_id) : config.allowedProjects ? project() : undefined });
      return {
        has_more: r.has_more,
        next_cursor: r.next_cursor,
        data: r.data.map((t) => ({ id: t.id, number: t.number, project_id: t.project_id, department_id: (t as { department_id?: string }).department_id, type: t.type, title: t.title, status: t.status, priority: t.priority, assignees: t.assignees?.map((x) => x.name), due_at: t.due_at, updated_at: t.updated_at })),
      };
    }),
  );

  server.registerTool(
    'get_task',
    { title: 'Get task', description: 'Full task with comments and timeline.', inputSchema: { task_id: z.string() }, annotations: READ },
    run(async (a: { task_id: string }) => {
      const t = await user.getTask(a.task_id);
      project(t.project_id);
      const [comments, timeline] = await Promise.all([
        user.listComments(a.task_id, 50).catch(() => ({ data: [] })),
        user.timeline(a.task_id).catch(() => ({ data: [] })),
      ]);
      return { ...t, comments: comments.data, timeline: timeline.data };
    }),
  );

  server.registerTool(
    'my_notifications',
    { title: 'My notifications', description: 'Last 50 notifications sent to me.', inputSchema: {}, annotations: READ },
    run(async () => user.notifications()),
  );

  server.registerTool(
    'get_report',
    {
      title: 'Report / dashboard numbers',
      description:
        'Numbers behind the dashboard for a date range (default last 30 days): tasks created/resolved, open, MTTA/MTTR, ' +
        'p90 time to acknowledge, escalations, per day, per priority, per project, top repeating alerts, top responders. Admins only.',
      inputSchema: { from: z.string().optional(), to: z.string().optional(), project_id: z.string().optional() },
      annotations: READ,
    },
    run(async (a: { from?: string; to?: string; project_id?: string }) =>
      user.stats({ ...a, project_id: a.project_id ? project(a.project_id) : undefined }),
    ),
  );

  server.registerTool(
    'my_open_work',
    {
      title: 'My open work',
      description: 'My unfinished tasks across all projects, most urgent first (not yet acknowledged, then priority, then due time). Max 20, with totals.',
      inputSchema: {},
      annotations: READ,
    },
    run(async () => {
      const r = await user.myOpenWork();
      // ack_token acknowledges without a session: never hand it to the model
      const data = r.data.filter((t) => !config.allowedProjects || config.allowedProjects.includes(t.project_id)).map(({ ack_token: _drop, ...t }) => t);
      return { ...r, data };
    }),
  );

  server.registerTool(
    'task_summary',
    {
      title: 'Home screen summary',
      description: 'What the app home screen shows: counts of my open / late / due-today work and my most urgent task; managers also get open and late counts per person.',
      inputSchema: { project_id: z.string().optional() },
      annotations: READ,
    },
    run(async (a: { project_id?: string }) => user.taskSummary({ project_id: a.project_id ? project(a.project_id) : config.allowedProjects ? project() : undefined })),
  );

  server.registerTool(
    'list_signed_in_sessions',
    { title: 'Signed-in sessions', description: 'Phones, browsers and AI agents signed in as me.', inputSchema: {}, annotations: READ },
    run(async () => user.listSessions()),
  );

  registerLibraryTools(server, {
    templates: user.templates,
    boards: user.boards,
    departments: user.departments,
    config,
    people: true,
    canPress: permission !== 'read',
    project,
    checkPriority,
    canBuild: permission === 'admin',
    whoCanBuild: 'Needs role manager, admin or owner.',
  });

  if (permission === 'read') return server;

  // ---------------- write: everyday work
  server.registerTool(
    'create_task',
    {
      title: 'Create task',
      description:
        'Create a task. No assignee_ids: a typed task goes to its department (on-call, leads, members), an untyped one to me. With template (key or id from list_templates) the template fills ' +
        'title, description, priority, questions and chase steps you leave out; fields fill {{fields.x}} in its title.',
      inputSchema: {
        title: z.string().min(1).max(200).optional().describe('Required unless template is given'),
        template: z.string().optional().describe('Task type key or id (list_templates)'),
        department_id: z.string().optional().describe('แผนก; default = the task type\'s department. With no assignee_ids a typed task goes to the department'),
        project_id: z.string().optional(),
        description: z.string().max(10000).optional(),
        priority: PriorityEnum.optional(),
        assignee_ids: z.array(z.string()).max(20).optional().describe('user ids from list_members'),
        due_at: z.string().optional(),
        tags: z.array(z.string()).max(20).optional(),
        fields: JsonObject.optional().describe('Values for the task type fields, by key (see get_template)'),
      },
      annotations: WRITE,
    },
    run(async ({ template, ...a }: { title?: string; template?: string; department_id?: string; project_id?: string; description?: string; priority?: Priority; assignee_ids?: string[]; due_at?: string; tags?: string[]; fields?: Record<string, unknown> }) => {
      if (!a.title && !template) throw new ToolInputError('Give a title, or a template that fills it.');
      const pid = a.project_id ? project(a.project_id) : template && !config.defaultProjectId && !config.allowedProjects ? undefined : project();
      const t = await user.createTask({ ...a, ...(template ? { type: template } : {}), project_id: pid, priority: checkPriority(a.priority) });
      return { id: t.id, number: t.number, status: t.status, priority: t.priority, app_url: t.app_url };
    }),
  );

  server.registerTool(
    'update_task',
    {
      title: 'Update task',
      description: 'Change status (in_progress, waiting, resolved, ...), title, description, due date, priority, department, assignees or field values.',
      inputSchema: {
        task_id: z.string(),
        status: StatusEnum.optional(),
        title: z.string().max(200).optional(),
        description: z.string().max(10000).optional(),
        due_at: z.string().nullable().optional(),
        priority: PriorityEnum.optional(),
        resolution_note: z.string().max(2000).optional(),
        department_id: z.string().nullable().optional().describe('Move to another department of the project (null = default)'),
        assignee_ids: z.array(z.string()).max(20).optional().describe('Reassign (replaces the list)'),
        fields: JsonObject.optional().describe('Field values to change, by key'),
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    run(async ({ task_id, ...patch }: { task_id: string; priority?: Priority; [k: string]: unknown }) => {
      checkPriority(patch.priority);
      await needProjectOf(task_id);
      const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      if (!Object.keys(clean).length) throw new ToolInputError('Nothing to update: give at least one field.');
      const t = await user.updateTask(task_id, clean);
      return { id: t.id, status: t.status, priority: t.priority, updated_at: t.updated_at };
    }),
  );

  server.registerTool(
    'acknowledge_task',
    { title: 'Acknowledge task', description: 'Say "I got it" (stops the chasing for me).', inputSchema: { task_id: z.string() }, annotations: { ...WRITE, idempotentHint: true } },
    run(async (a: { task_id: string }) => {
      await needProjectOf(a.task_id);
      const t = await user.acknowledgeTask(a.task_id);
      return { id: t.id, status: t.status };
    }),
  );

  server.registerTool(
    'press_task_button',
    {
      title: 'Press a task button',
      description: 'Press one of the task\'s action buttons (see actions in get_task), as if tapped in the app. Some buttons send commands to other systems.',
      inputSchema: { task_id: z.string(), action_id: z.string(), comment: z.string().max(2000).optional(), inputs: JsonObject.optional() },
      annotations: { ...WRITE, destructiveHint: true },
    },
    run(async (a: { task_id: string; action_id: string; comment?: string; inputs?: Record<string, unknown> }) => {
      await needProjectOf(a.task_id);
      const r = await user.pressAction(a.task_id, a.action_id, { comment: a.comment, inputs: a.inputs });
      return { task: { id: r.task.id, status: r.task.status }, message: r.message };
    }),
  );

  server.registerTool(
    'add_comment',
    { title: 'Comment on task', description: 'Post a message in the task chat as me.', inputSchema: { task_id: z.string(), text: z.string().min(1).max(4000) }, annotations: WRITE },
    run(async (a: { task_id: string; text: string }) => {
      await needProjectOf(a.task_id);
      return user.addComment(a.task_id, a.text);
    }),
  );

  server.registerTool(
    'attach_file',
    {
      title: 'Attach file to task',
      description: 'Attach a photo or file to a task, as me (max 20 files per task). Send the content base64-encoded.',
      inputSchema: {
        task_id: z.string(),
        filename: z.string().min(1).max(200),
        content_base64: z.string().min(1).max(14_000_000).describe('File content, base64 (about 10 MB max)'),
        content_type: z.string().max(100).optional().describe('e.g. image/jpeg, application/pdf (default from the file name)'),
      },
      annotations: WRITE,
    },
    run(async (a: { task_id: string; filename: string; content_base64: string; content_type?: string }) => {
      await needProjectOf(a.task_id);
      const b64 = a.content_base64.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new ToolInputError('content_base64 is not valid base64.');
      const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      if (!data.length) throw new ToolInputError('The file is empty.');
      const r = await user.attachFiles(a.task_id, [{ data, filename: a.filename, contentType: a.content_type ?? guessType(a.filename) }]);
      return { data: r.data.map(({ download_url: _u, download_url_expires_at: _e, ...f }) => f) };
    }),
  );

  server.registerTool(
    'send_test_alert',
    {
      title: 'Send test alert to myself',
      description: 'Ring my own phone with a test alert in a project, to check notifications work.',
      inputSchema: { project_id: z.string().optional(), priority: z.enum(['critical', 'high', 'normal']).optional(), title: z.string().max(200).optional() },
      annotations: WRITE,
    },
    run(async (a: { project_id?: string; priority?: 'critical' | 'high' | 'normal'; title?: string }) =>
      user.testAlert(project(a.project_id), { priority: checkPriority(a.priority), title: a.title }),
    ),
  );

  if (permission !== 'admin') return server;

  // ---------------- admin: settings (the server still checks the person's role)
  server.registerTool(
    'create_project',
    { title: 'Create project', description: 'Managers and up.', inputSchema: { name: z.string().min(1).max(100), kind: z.enum(['sales', 'factory', 'general']).optional() }, annotations: WRITE },
    run(async (a: { name: string; kind?: 'sales' | 'factory' | 'general' }) => {
      if (config.allowedProjects) throw new ToolInputError('Creating projects is off while ACTBELL_MCP_PROJECTS limits the agent to some projects.');
      return user.createProject(a);
    }),
  );

  server.registerTool(
    'update_project',
    {
      title: 'Update project',
      description: 'Rename, change kind, archive or unarchive.',
      inputSchema: { project_id: z.string(), name: z.string().max(100).optional(), kind: z.enum(['sales', 'factory', 'general']).optional(), archived: z.boolean().optional() },
      annotations: WRITE,
    },
    run(async ({ project_id, ...patch }: { project_id: string; name?: string; kind?: 'sales' | 'factory' | 'general'; archived?: boolean }) =>
      user.updateProject(project(project_id), patch),
    ),
  );

  server.registerTool(
    'add_project_members',
    { title: 'Add people to project', description: 'Limit a project to these people (plus managers).', inputSchema: { project_id: z.string(), user_ids: z.array(z.string()).min(1).max(100) }, annotations: WRITE },
    run(async (a: { project_id: string; user_ids: string[] }) => user.addProjectMembers(project(a.project_id), a.user_ids)),
  );

  server.registerTool(
    'remove_project_member',
    { title: 'Remove person from project', description: 'Take a person out of a project (managers and up). They keep their account.', inputSchema: { project_id: z.string(), user_id: z.string() }, annotations: DESTRUCTIVE },
    run(async (a: { project_id: string; user_id: string }) => user.removeProjectMember(project(a.project_id), a.user_id)),
  );

  server.registerTool(
    'update_member',
    {
      title: 'Change member',
      description: 'Change role, deactivate, or set employee code. Admins only; the owner cannot be changed.',
      inputSchema: { user_id: z.string(), role: RoleEnum.optional(), active: z.boolean().optional(), external_id: z.string().max(60).nullable().optional() },
      annotations: DESTRUCTIVE,
    },
    run(async ({ user_id, ...patch }: { user_id: string; role?: z.infer<typeof RoleEnum>; active?: boolean; external_id?: string | null }) => user.updateMember(user_id, patch)),
  );

  server.registerTool(
    'invite_member',
    {
      title: 'Invite people',
      description: 'Create an invite link (send it to the person yourself). Inviting an admin needs admin role.',
      inputSchema: {
        email: z.string().email().optional(),
        role: RoleEnum.optional(),
        project_ids: z.array(z.string()).optional(),
        max_uses: z.number().int().min(1).max(1000).optional(),
        expires_in_days: z.number().int().min(1).max(30).optional(),
      },
      annotations: WRITE,
    },
    run(async (a: { email?: string; role?: z.infer<typeof RoleEnum>; project_ids?: string[]; max_uses?: number; expires_in_days?: number }) => {
      a.project_ids?.forEach((p) => project(p));
      return user.createInvite(a);
    }),
  );

  server.registerTool(
    'list_invites',
    { title: 'List invites', description: 'Invites and how many times each was used.', inputSchema: {}, annotations: READ },
    run(async () => user.listInvites()),
  );

  server.registerTool(
    'revoke_invite',
    { title: 'Revoke invite', description: 'The invite link stops working.', inputSchema: { invite_id: z.string() }, annotations: DESTRUCTIVE },
    run(async (a: { invite_id: string }) => user.revokeInvite(a.invite_id)),
  );

  server.registerTool(
    'list_ingest_links',
    { title: 'List alert links', description: 'Ingest links (URLs other systems call to send alerts) of a project.', inputSchema: { project_id: z.string().optional() }, annotations: READ },
    run(async (a: { project_id?: string }) => user.listIngestTokens(project(a.project_id))),
  );

  server.registerTool(
    'create_ingest_link',
    {
      title: 'Create alert link',
      description:
        'Create an ingest URL that any system can call to send alerts into a project (no API key needed). A project has one ' +
        'active link: making a new one stops the old one at once. The URL is a secret: put it in the sending system, do not ' +
        'paste it in chat or commit it to code.',
      inputSchema: { project_id: z.string().optional(), name: z.string().max(100).optional(), default_priority: PriorityEnum.optional() },
      annotations: WRITE,
    },
    run(async (a: { project_id?: string; name?: string; default_priority?: Priority }) =>
      user.createIngestToken(project(a.project_id), { name: a.name, defaults: a.default_priority ? { priority: checkPriority(a.default_priority) } : {} }),
    ),
  );

  server.registerTool(
    'revoke_ingest_link',
    { title: 'Revoke alert link', description: 'The ingest URL stops working immediately.', inputSchema: { project_id: z.string(), token_id: z.string() }, annotations: DESTRUCTIVE },
    run(async (a: { project_id: string; token_id: string }) => user.revokeIngestToken(project(a.project_id), a.token_id)),
  );

  server.registerTool(
    'list_api_keys',
    { title: 'List API keys', description: 'API keys of the organization (no secrets). Admins only.', inputSchema: {}, annotations: READ },
    run(async () => user.listApiKeys()),
  );

  server.registerTool(
    'create_api_key',
    {
      title: 'Create API key',
      description:
        'Create an API key for another system. Give the fewest scopes and limit it to projects. Prefer mode "test" while ' +
        'setting up. The key is a secret shown once: put it in the other system\'s secret store, do not paste it in chat. Admins only.',
      inputSchema: {
        name: z.string().min(1).max(100),
        scopes: z.array(z.enum(API_KEY_SCOPES)).min(1),
        mode: z.enum(['live', 'test']).optional(),
        project_ids: z.array(z.string()).optional(),
        rate_limit_per_min: z.number().int().min(1).max(10000).optional(),
      },
      annotations: WRITE,
    },
    run(async (a: { name: string; scopes: (typeof API_KEY_SCOPES)[number][]; mode?: 'live' | 'test'; project_ids?: string[]; rate_limit_per_min?: number }) => {
      a.project_ids?.forEach((p) => project(p));
      if (config.allowedProjects && !a.project_ids?.length) throw new ToolInputError(`Set project_ids (allowed: ${config.allowedProjects.join(', ')})`);
      return user.createApiKey(a);
    }),
  );

  server.registerTool(
    'revoke_api_key',
    { title: 'Revoke API key', description: 'The key stops working immediately. Admins only.', inputSchema: { key_id: z.string() }, annotations: DESTRUCTIVE },
    run(async (a: { key_id: string }) => user.revokeApiKey(a.key_id)),
  );

  server.registerTool(
    'list_escalation_policies',
    { title: 'List escalation policies', description: 'Who gets chased next when nobody acknowledges. Admins only.', inputSchema: {}, annotations: READ },
    run(async () => user.listEscalationPolicies()),
  );

  server.registerTool(
    'save_escalation_policy',
    {
      title: 'Create or update escalation policy',
      description: 'Without policy_id creates a new policy; with it replaces that policy. Admins only.',
      inputSchema: { policy_id: z.string().optional(), ...PolicySchema },
      annotations: WRITE,
    },
    run(async ({ policy_id, ...p }: { policy_id?: string } & Record<string, unknown>) =>
      policy_id ? user.updateEscalationPolicy(policy_id, p as never) : user.createEscalationPolicy(p as never),
    ),
  );

  server.registerTool(
    'set_project_default_policy',
    { title: 'Set project escalation', description: 'Default escalation policy for new tasks in a project (null to clear). Admins only.', inputSchema: { project_id: z.string(), policy_id: z.string().nullable() }, annotations: WRITE },
    run(async (a: { project_id: string; policy_id: string | null }) => user.setProjectDefaultPolicy(project(a.project_id), a.policy_id)),
  );

  server.registerTool(
    'list_oncall_schedules',
    { title: 'List on-call schedules', description: 'Duty rotations. Admins only.', inputSchema: {}, annotations: READ },
    run(async () => user.listOncallSchedules()),
  );

  server.registerTool(
    'save_oncall_schedule',
    {
      title: 'Create or update on-call schedule',
      description: 'Without schedule_id creates a rotation; with it replaces that schedule. Admins only.',
      inputSchema: { schedule_id: z.string().optional(), ...ScheduleSchema },
      annotations: WRITE,
    },
    run(async ({ schedule_id, ...s }: { schedule_id?: string } & Record<string, unknown>) =>
      schedule_id ? user.updateOncallSchedule(schedule_id, s as never) : user.createOncallSchedule(s as never),
    ),
  );

  server.registerTool(
    'who_is_on_call',
    { title: 'Who is on call', description: 'Who is on duty now (or at a time), per level.', inputSchema: { schedule_id: z.string(), at: z.string().optional(), levels: z.number().int().min(1).max(5).optional() }, annotations: READ },
    run(async (a: { schedule_id: string; at?: string; levels?: number }) => user.whoIsOnCall(a.schedule_id, { at: a.at, levels: a.levels })),
  );

  if (!opts.remote) {
    server.registerTool(
      'sign_out_session',
      { title: 'Sign out a device', description: 'Sign one of my sessions out (from list_signed_in_sessions).', inputSchema: { session_id: z.string() }, annotations: DESTRUCTIVE },
      run(async (a: { session_id: string }) => user.revokeSession(a.session_id)),
    );
  }

  return server;
}
