/**
 * Templates and Action Boards / dashboards: shared by API-key mode and "sign in as me" mode
 * (stdio and hosted). Board writes always run the server validator first and hand its report
 * back to the AI, so nothing is silently dropped.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BoardDoc, Boards, Departments, Field, Template, TemplateInput, Templates } from 'actbell';
import { z } from 'zod';
import { DESTRUCTIVE, JsonObject, PriorityEnum, READ, ToolInputError, WRITE, fail, ok, run, type McpConfig } from './common.js';

export interface LibraryDeps {
  templates: Templates;
  boards: Boards;
  departments: Departments;
  config: McpConfig;
  /** "Sign in as me" mode: department writes, default board and board buttons exist only for people. */
  people: boolean;
  /** People mode: may press board buttons (write permission). */
  canPress: boolean;
  project: (id?: string) => string;
  checkPriority: <P extends 'critical' | 'high' | 'normal' | 'low' | undefined>(p: P) => P;
  /** Register create/update/delete/validate tools. */
  canBuild: boolean;
  /** Who may build, for tool descriptions. */
  whoCanBuild: string;
}

const EscalationStep = z.object({
  after_minutes: z.number().int().min(0).max(7 * 1440),
  action: z.enum(['push', 'ai_call', 'notify_supervisor', 'notify_oncall']),
});
const FIELD_KEY = /^[a-z][a-z0-9_]{0,39}$/;
const FieldSchema = z
  .object({
    key: z.string().regex(FIELD_KEY).describe('a-z 0-9 _, unique in the task type'),
    label: z.string().min(1).max(60),
    type: z.enum(['text', 'long_text', 'number', 'date', 'datetime', 'select', 'multi_select', 'checkbox', 'person', 'photo', 'scan', 'gps']),
    required: z.boolean().optional().describe('Enforced when a person creates the task (app or board button)'),
    options: z.array(z.object({ value: z.string().min(1), label: z.string().min(1).max(60) })).min(1).max(50).optional().describe('select / multi_select only, and required there'),
    unit: z.string().max(20).optional(),
    default: z.unknown().optional(),
    help: z.string().max(200).optional(),
  })
  .describe('date = YYYY-MM-DD; person = usr_ id; photo = att_ ids; gps = {lat,lng}');
const TemplateFields = {
  name: z.string().min(1).max(100).describe('Shown when people pick what kind of task to create'),
  key: z.string().regex(/^[a-z][a-z0-9_]{0,59}$/).nullable().optional().describe('Stable key, e.g. machine_down; tasks and board buttons use it'),
  project_id: z.string().nullable().optional().describe('Project of this task type. null = library template (ต้นแบบ) to copy into projects'),
  department_id: z.string().nullable().optional().describe('แผนก (dep_...) that gets these tasks when nobody is assigned; project is taken from it'),
  fields: z.array(FieldSchema).max(30).optional().describe('What people fill in when creating the task'),
  title: z.string().min(1).max(200).describe('Task title; may use {{fields.x}}, e.g. "Machine {{fields.machine}} stopped"'),
  description: z.string().max(10000).nullable().optional(),
  priority: PriorityEnum.optional().describe('Default normal. critical rings through Do Not Disturb'),
  questions: z.array(z.string().min(1).max(300)).max(5).optional().describe('Up to 5 questions the assignee answers when closing'),
  escalation: z
    .array(EscalationStep)
    .max(10)
    .optional()
    .describe('Chase steps. push = assignees again; ai_call = ring assignees; notify_supervisor = leads of the task department (else managers); notify_oncall = whoever is on duty'),
  board_id: z.string().nullable().optional().describe('Board to open from tasks of this type'),
};

export const BOARD_FORMAT = {
  summary:
    'A board is JSON, never code: one screen in the ActBell app that can mix buttons that create tasks or send commands, ' +
    'forms, live machine values (gauges, charts) and live task numbers and lists (queries). The server keeps only what ' +
    'matches this format and drops the rest; validate_board shows exactly what it would drop. Fastest start for a project: ' +
    'create_default_board (count tiles + one button per task type + list of open work), then edit it.',
  top_level: {
    kind: '"board" (required)',
    schemaVersion: '2 (required)',
    name: 'text ≤ 80',
    description: 'text ≤ 500 (optional)',
    theme: '{ primary?, background?, accent?: "#RRGGBB", density?: "compact" | "comfortable" } (optional)',
    queries: '{ "<qid>": Query } at most 20: live task numbers/lists the widgets bind to (see queries)',
    widgets: 'array, at most 40, shown in order',
    layouts: 'optional { mobile|tablet|desktop: { auto: true } | { auto: false, items: { <widgetId>: {x,y,w,h} } } }; columns: mobile 4, tablet 8, desktop 12',
  },
  queries: {
    shape: '{ template?: [task type key | tpl_ id] (≤20), department?: dep_ id, status?: open (default) | closed | all, assignee?: me | usr_ id, range?: today | 7d | 30d | all, group_by?: status | priority | assignee | department | template | fields.<key>, limit?: 1–50 }',
    bindings: '"{{query:<qid>.count}}" as a widget value (number tiles, gauges); "{{query:<qid>}}" as the source of a task_list or chart',
    notes: 'range filters created_at (resolved time for closed). Counts follow the viewer\'s rights; a board with project_id counts only that project.',
  },
  widget_common: {
    id: 'lowercase a-z 0-9 _, starts with a letter, ≤ 40, unique (needed for layouts, forms and button presses)',
    type: 'one of the widget types below',
    w: 'width in grid columns 1–12 (optional)',
    h: 'height in rows 1–12 (optional)',
    visibleIf: '{ path, op: eq|neq|gt|gte|lt|lte|in|exists|empty, value? } show only when the condition holds',
    onUnavailable: '"grey" | "last_value" | "hide" when the data source is offline',
  },
  widget_types: {
    text: { text: 'text ≤ 500' },
    value: { label: 'label', value: 'binding', unit: 'label', source: 'source' },
    status: { label: 'label', value: 'binding', source: 'source' },
    gauge: { label: 'label', value: 'binding', min: 'number', max: 'number', source: 'source' },
    chart: { label: 'label', chart: 'line|bar|pie|area', range: '1h|24h|7d|30d', series: 'expression', source: 'source' },
    task_list: { label: 'label', source: '"{{query:<qid>}}" (required)', show: '[assignee, due, status, priority, department, template]' },
    image: { label: 'label', src: 'public https URL or binding', source: 'source' },
    qr: { label: 'label', value: 'binding' },
    barcode: { label: 'label', value: 'binding', format: 'code128|ean13|code39' },
    divider: {},
    button: { label: 'label (required)', style: 'primary|default|danger', action: 'action (required)', confirm: 'label: ask before running', verify: 'none|pin|biometric|biometric_only' },
    toggle: { label: 'label', value: 'binding', action: 'action (required)', verify: 'none|pin|biometric|biometric_only' },
    select: { label: 'label', options: '[{ value, label }] at most 20' },
    input: {
      label: 'label',
      input: 'text|number|date|time|qr_scan|barcode_scan|text_scan|photo|signature|gps|nfc',
      pattern: 'regex (simple, no nested quantifiers)', min: 'number', max: 'number', required: 'boolean',
    },
    form: { label: 'label', fields: 'array of input/select/toggle/text widgets, at most 30', submit: 'label of the submit button', action: 'action', verify: 'none|pin|biometric|biometric_only' },
  },
  value_kinds: {
    label: 'plain text ≤ 60 (HTML is stripped)',
    binding: '"{{name}}" / "{{a.b.c}}" (machine value written by a system), "{{query:<qid>.count}}", or a number',
    source: '"{{source:name}}" (machine data source an admin maps) or "{{query:<qid>}}"',
    expression: 'JSONata-like, ≤ 500 chars, only $sum $count $average $max $min $round $floor $ceil $abs $string $number $boolean $substring $uppercase $lowercase $trim $contains $join $split $now $toMillis $fromMillis $map $filter $sort $reverse $distinct $keys $lookup $exists $formatNumber; no function definitions',
  },
  actions: {
    create_task:
      '{ type: "create_task", template: "<task type key or tpl_ id>" (required, must exist), preset?: { <fieldKey>: value, priority?, assignee?: "me" | "department" (default) | usr_ id }, ' +
      'ask?: [fieldKey] (omit = ask every field not in preset; [] = one tap), confirm?: label } — the server creates the task with the task type\'s fields',
    command: '{ type: "command", command: "{{command:name}}", args? } — sends a command to another system through an org connector (an admin binds the name)',
    acknowledge: '{ type: "acknowledge" }',
    open_board: '{ type: "open_board", board: "<board key or id>" }',
    open_url: '{ type: "open_url", url: "https://public.example/..." } (https, no private IPs, no user:pass)',
    call_phone: '{ type: "call_phone", phone: "+66812345678" | "{{binding}}" } opens the phone dialer',
    call_user: '{ type: "call_user", args?: {...} }',
  },
  rules: [
    'Create the task types (create_template / copy_template) before buttons that use them: saving a button with an unknown template fails.',
    'Never put secrets, tokens, passwords, API keys or headers in a board: those keys are removed. Refer to connectors by name ({{connector:erp}}, {{command:open_gate}}, {{source:line3}}).',
    'No JavaScript, HTML or iframes. Text is always shown as text.',
    'Safety-critical machine commands (emergency stop) are never allowed from a board; the machine side decides.',
    'Limits: 256 KB, 40 widgets, 20 queries, 20 options, 30 form fields, nesting depth 12.',
    'Write labels in the language of the people who use the board (Thai for Thai teams).',
  ],
  example: {
    kind: 'board',
    schemaVersion: 2,
    name: 'ไลน์ 3',
    theme: { primary: '#F59E0B', density: 'comfortable' },
    queries: {
      open_repairs: { template: ['machine_down'], status: 'open', limit: 10 },
      done_today: { template: ['machine_down'], status: 'closed', range: 'today' },
    },
    widgets: [
      { id: 'open_count', type: 'value', label: 'แจ้งซ่อมค้าง', value: '{{query:open_repairs.count}}', w: 6 },
      { id: 'done_count', type: 'value', label: 'ซ่อมเสร็จวันนี้', value: '{{query:done_today.count}}', w: 6 },
      { id: 'temp', type: 'gauge', label: 'อุณหภูมิ', value: '{{line3.temp}}', min: 0, max: 120, source: '{{source:line3}}', onUnavailable: 'grey', w: 6 },
      {
        id: 'report_down', type: 'button', label: 'แจ้งเครื่องเสีย', style: 'danger', w: 6,
        action: { type: 'create_task', template: 'machine_down', preset: { priority: 'high' }, ask: ['machine', 'photo'], confirm: 'ยืนยันแจ้งซ่อม' },
      },
      { id: 'repairs', type: 'task_list', label: 'งานซ่อมที่ยังไม่เสร็จ', source: '{{query:open_repairs}}', show: ['assignee', 'due', 'status'], w: 12 },
    ],
  },
};

const slimTemplate = (t: Template) => ({
  id: t.id, key: t.key, name: t.name, project_id: t.project_id, department_id: t.department_id, title: t.title, priority: t.priority,
  fields: (t.fields ?? []).map((f: Field) => `${f.key}:${f.type}${f.required ? '*' : ''}`), questions: t.questions?.length ?? 0,
  escalation_steps: t.escalation?.length ?? 0, board_id: t.board_id, version: t.version, updated_at: t.updated_at,
});

function docOf(input: unknown): BoardDoc {
  let d = input;
  if (typeof d === 'string') {
    try {
      d = JSON.parse(d);
    } catch {
      throw new ToolInputError('doc is not valid JSON.');
    }
  }
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new ToolInputError('doc must be a JSON object (see get_board_format).');
  return d as BoardDoc;
}

export function registerLibraryTools(server: McpServer, deps: LibraryDeps) {
  const { templates, boards, departments, config, project, checkPriority } = deps;
  const restricted = !!config.allowedProjects;
  /** Org-wide/library items (project_id null) are off-limits while the agent is limited to some projects. */
  const checkItemProject = (pid: string | null | undefined, what: string) => {
    if (!restricted) return;
    if (!pid) throw new ToolInputError(`This ${what} is org-wide; the MCP server is limited to projects ${config.allowedProjects!.join(', ')}.`);
    project(pid);
  };
  /** While limited to some projects, a department must belong to one of them. */
  const checkDept = async (depId: string | null | undefined) => {
    if (!restricted || !depId) return;
    for (const pid of config.allowedProjects!) {
      const r = await departments.list(pid).catch(() => ({ data: [] as { id: string }[] }));
      if ((r.data ?? []).some((d) => d.id === depId)) return;
    }
    throw new ToolInputError(`Department ${depId} is not in the projects this MCP server may touch (${config.allowedProjects!.join(', ')}).`);
  };
  const needProject = (pid: string | null | undefined) => {
    if (restricted && !pid) throw new ToolInputError(`Set project_id (allowed: ${config.allowedProjects!.join(', ')})`);
    return pid ? project(pid) : pid;
  };

  // ---------------- read
  server.registerTool(
    'list_departments',
    {
      title: 'List departments',
      description: 'Departments (แผนก) of a project with their members (lead/member) and task types. Tasks with nobody assigned go to the department: on-call person, else leads, else members.',
      inputSchema: { project_id: z.string().optional() },
      annotations: READ,
    },
    run(async (a: { project_id?: string }) => {
      const r = await departments.list(project(a.project_id));
      return {
        data: r.data.map((d) => ({
          id: d.id, name: d.name, is_default: d.is_default, sort: d.sort, oncall_schedule_id: d.oncall_schedule_id,
          members: d.members, task_types: d.task_types?.map((t) => ({ id: t.id, key: t.key, name: t.name })),
        })),
      };
    }),
  );

  server.registerTool(
    'list_templates',
    {
      title: 'List task types',
      description:
        'Task types (แบบงาน) of a project or department, or library templates (ต้นแบบ, library: true) that can be copied into a project. ' +
        'A task type gives new tasks their title, fields to fill, priority, questions and chase steps.',
      inputSchema: { project_id: z.string().optional(), department_id: z.string().optional(), library: z.boolean().optional() },
      annotations: READ,
    },
    run(async (a: { project_id?: string; department_id?: string; library?: boolean }) => {
      const r = await templates.list({ project_id: a.project_id ? project(a.project_id) : undefined, department_id: a.department_id, library: a.library });
      return { data: r.data.map(slimTemplate), fields_legend: 'key:type, * = required' };
    }),
  );

  server.registerTool(
    'get_template',
    { title: 'Get task type', description: 'One task type / template in full (fields, escalation, ...), by id (tpl_...) or key.', inputSchema: { template: z.string().describe('id or key') }, annotations: READ },
    run(async (a: { template: string }) => {
      const t = await templates.get(a.template);
      if (t.project_id) checkItemProject(t.project_id, 'template');
      return t;
    }),
  );

  server.registerTool(
    'list_boards',
    {
      title: 'List boards',
      description: 'Boards: screens in the app with buttons, forms, live machine values and live task counts/lists.',
      inputSchema: { project_id: z.string().optional() },
      annotations: READ,
    },
    run(async (a: { project_id?: string }) => {
      const r = await boards.list({ project_id: a.project_id ? project(a.project_id) : undefined });
      return { data: r.data.map((b) => ({ id: b.id, name: b.name, project_id: b.project_id, widgets: b.doc?.widgets?.length ?? 0, version: b.version, updated_at: b.updated_at })) };
    }),
  );

  server.registerTool(
    'get_board',
    { title: 'Get board', description: 'One board with its full JSON doc (edit it and pass it to update_board).', inputSchema: { board_id: z.string() }, annotations: READ },
    run(async (a: { board_id: string }) => {
      const b = await boards.get(a.board_id);
      if (b.project_id) checkItemProject(b.project_id, 'board');
      return b;
    }),
  );

  server.registerTool(
    'get_board_data',
    {
      title: 'What a board shows now',
      description: 'Live values of a board: machine values and each query\'s count, groups and task list, as people see it in the app.',
      inputSchema: { board_id: z.string() },
      annotations: READ,
    },
    run(async (a: { board_id: string }) => {
      if (restricted) checkItemProject((await boards.get(a.board_id)).project_id, 'board');
      return boards.data(a.board_id);
    }),
  );

  server.registerTool(
    'get_board_format',
    {
      title: 'Board JSON format',
      description: 'The JSON format of boards: queries over tasks, widget types, actions (create_task with preset/ask), bindings, limits, safety rules and an example. Read this before writing a board.',
      inputSchema: {},
      annotations: { ...READ, openWorldHint: false },
    },
    async () => ok(BOARD_FORMAT),
  );

  if (deps.people && deps.canPress) {
    server.registerTool(
      'press_board_button',
      {
        title: 'Press a board button',
        description:
          'Press a button / toggle or submit a form on a board as me (see widget ids in get_board). A create_task button makes the task on ' +
          'the server (inputs = the asked fields); command buttons send commands to other systems. Buttons that need PIN or fingerprint cannot be pressed by an agent.',
        inputSchema: { board_id: z.string(), widget_id: z.string(), inputs: JsonObject.optional().describe('Form / field values by key'), value: z.unknown().optional().describe('Toggle value') },
        annotations: { ...WRITE, destructiveHint: true },
      },
      run(async (a: { board_id: string; widget_id: string; inputs?: Record<string, unknown>; value?: unknown }) => {
        if (restricted) checkItemProject((await boards.get(a.board_id)).project_id, 'board');
        return boards.press(a.board_id, { widget_id: a.widget_id, inputs: a.inputs, value: a.value, verification: 'none' });
      }),
    );
  }

  if (!deps.canBuild) return;

  // ---------------- build: departments (people only)
  if (deps.people) {
    server.registerTool(
      'create_department',
      { title: 'Create department', description: `Add a department (แผนก) to a project. ${deps.whoCanBuild}`, inputSchema: { project_id: z.string().optional(), name: z.string().min(1).max(80), sort: z.number().int().optional() }, annotations: WRITE },
      run(async (a: { project_id?: string; name: string; sort?: number }) => departments.create(project(a.project_id), { name: a.name, sort: a.sort })),
    );

    server.registerTool(
      'update_department',
      {
        title: 'Update department',
        description: `Rename, reorder, or set the on-call schedule (sch_..., null to clear) whose person on duty gets the department's unassigned tasks. ${deps.whoCanBuild}`,
        inputSchema: { department_id: z.string(), name: z.string().min(1).max(80).optional(), sort: z.number().int().optional(), oncall_schedule_id: z.string().nullable().optional() },
        annotations: { ...WRITE, idempotentHint: true },
      },
      run(async ({ department_id, ...patch }: { department_id: string; name?: string; sort?: number; oncall_schedule_id?: string | null }) => {
        const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
        if (!Object.keys(clean).length) throw new ToolInputError('Nothing to update: give at least one field.');
        await checkDept(department_id);
        return departments.update(department_id, clean);
      }),
    );

    server.registerTool(
      'set_department_members',
      {
        title: 'Set department members',
        description: `Replace the whole member list of a department. Leads get the department's escalations ("notify supervisor"). ${deps.whoCanBuild}`,
        inputSchema: { department_id: z.string(), members: z.array(z.object({ user_id: z.string(), role: z.enum(['lead', 'member']).optional() })).max(200) },
        annotations: { ...WRITE, idempotentHint: true },
      },
      run(async (a: { department_id: string; members: { user_id: string; role?: 'lead' | 'member' }[] }) => {
        await checkDept(a.department_id);
        return departments.setMembers(a.department_id, a.members);
      }),
    );

    server.registerTool(
      'delete_department',
      { title: 'Delete department', description: `Delete a department; its task types and tasks move to the project's default department. The default one cannot be deleted. ${deps.whoCanBuild}`, inputSchema: { department_id: z.string() }, annotations: DESTRUCTIVE },
      run(async (a: { department_id: string }) => {
        await checkDept(a.department_id);
        await departments.delete(a.department_id);
        return { deleted: a.department_id };
      }),
    );

    server.registerTool(
      'create_default_board',
      {
        title: 'Create starter board for a project',
        description: `Make a ready board for a project: open / mine / done-today counts, one "new task" button per task type, and a list of open work. Edit it afterwards with update_board. ${deps.whoCanBuild}`,
        inputSchema: { project_id: z.string().optional() },
        annotations: WRITE,
      },
      run(async (a: { project_id?: string }) => {
        const b = await boards.createDefault(project(a.project_id));
        return { id: b.id, name: b.name, project_id: b.project_id, version: b.version, widgets: b.doc?.widgets?.map((w) => `${String(w.id)} (${String(w.type)})`) };
      }),
    );
  }

  // ---------------- build: boards (validate first, report back)
  server.registerTool(
    'validate_board',
    {
      title: 'Check a board',
      description:
        'Check a board doc without saving: returns ok, the cleaned doc, and every part that would be removed or changed with the reason. ' +
        'removed = 0 means it is valid as written (unknown task types in buttons are only caught when saving).',
      inputSchema: { doc: JsonObject.describe('Board JSON, see get_board_format') },
      annotations: { ...READ, idempotentHint: true },
    },
    run(async (a: { doc: unknown }) => boards.validate(docOf(a.doc))),
  );

  /** Validate, refuse with the report unless clean (or accept_changes), then save. */
  const saveBoard = async (a: { doc: unknown; project_id?: string | null; accept_changes?: boolean }, existing?: { id: string; version: number }) => {
    const doc = docOf(a.doc);
    const v = await boards.validate(doc);
    if (!v.ok || ((v.removed ?? v.report?.length ?? 0) > 0 && !a.accept_changes)) {
      return fail(
        new ToolInputError(
          JSON.stringify(
            {
              saved: false,
              reason: v.ok
                ? 'The server would remove or change the parts below. Fix them and call again, or call again with accept_changes: true to save the cleaned doc.'
                : 'This doc cannot be saved. Fix the problems below and call again.',
              problems: v.report,
              summary_th: v.summary,
            },
            null,
            2,
          ),
        ),
      );
    }
    const body = { doc, project_id: a.project_id };
    const b = existing ? await boards.update(existing.id, body, { ifMatch: existing.version }) : await boards.create(body);
    return ok({ saved: true, id: b.id, name: b.name, project_id: b.project_id, version: b.version, changed_by_server: b.sanitize_report ?? v.report });
  };

  server.registerTool(
    'create_board',
    {
      title: 'Create board',
      description:
        'Create a board (buttons that create tasks or send commands, forms, live values, task counts and lists). Call get_board_format first, ' +
        'and create the task types its buttons use first. The doc is checked first: if the server would drop anything you get the list back ' +
        `and nothing is saved, unless accept_changes is true. ${deps.whoCanBuild}`,
      inputSchema: {
        doc: JsonObject.describe('Board JSON (kind "board", schemaVersion 2, name, queries, widgets, layouts)'),
        project_id: z.string().optional().describe('Leave out for an org-wide board'),
        accept_changes: z.boolean().optional().describe('Save even if the server has to remove parts (default false)'),
      },
      annotations: WRITE,
    },
    async (a: { doc: unknown; project_id?: string; accept_changes?: boolean }) => {
      try {
        return await saveBoard({ ...a, project_id: needProject(a.project_id) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'update_board',
    {
      title: 'Update board',
      description:
        'Replace a board\'s doc (read it with get_board, change it, send the whole doc). Checked like create_board. ' +
        'Fails with version_conflict if someone changed it after you read it: read again and redo the change. ' + deps.whoCanBuild,
      inputSchema: {
        board_id: z.string(),
        doc: JsonObject.describe('The whole new board JSON'),
        project_id: z.string().nullable().optional().describe('Move to another project; null = org-wide; leave out to keep'),
        accept_changes: z.boolean().optional(),
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a: { board_id: string; doc: unknown; project_id?: string | null; accept_changes?: boolean }) => {
      try {
        const cur = await boards.get(a.board_id);
        checkItemProject(cur.project_id, 'board');
        const pid = a.project_id === undefined ? cur.project_id : a.project_id === null ? null : project(a.project_id);
        if (pid !== cur.project_id) checkItemProject(pid, 'board');
        return await saveBoard({ doc: a.doc, project_id: pid, accept_changes: a.accept_changes }, { id: cur.id, version: cur.version });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'delete_board',
    { title: 'Delete board', description: `Delete a board. Task types that open it lose the link. ${deps.whoCanBuild}`, inputSchema: { board_id: z.string() }, annotations: DESTRUCTIVE },
    run(async (a: { board_id: string }) => {
      const cur = await boards.get(a.board_id);
      checkItemProject(cur.project_id, 'board');
      await boards.delete(cur.id);
      return { deleted: cur.id, name: cur.name };
    }),
  );

  // ---------------- build: task types / templates
  server.registerTool(
    'create_template',
    {
      title: 'Create task type',
      description:
        'Create a task type (แบบงาน) in a project/department, or a library template (project_id null). Give fields for what people fill in. ' +
        `New tasks with type = its key (and board buttons) use it. Never put secrets or internal URLs in it. ${deps.whoCanBuild}`,
      inputSchema: TemplateFields,
      annotations: WRITE,
    },
    run(async (a: TemplateInput) => {
      if (restricted && !a.project_id && !a.department_id) throw new ToolInputError(`Set project_id or department_id (allowed projects: ${config.allowedProjects!.join(', ')})`);
      await checkDept(a.department_id);
      return templates.create({ ...a, project_id: a.project_id ? project(a.project_id) : a.project_id, priority: checkPriority(a.priority) });
    }),
  );

  server.registerTool(
    'copy_template',
    {
      title: 'Copy task type into a project',
      description: `Copy a template (e.g. from the library, list_templates library: true) into a project/department as a new task type with its fields, questions and chase steps. ${deps.whoCanBuild}`,
      inputSchema: {
        template: z.string().describe('id or key of the template to copy'),
        project_id: z.string().optional(),
        department_id: z.string().optional(),
        name: z.string().min(1).max(100).optional(),
        key: z.string().regex(/^[a-z][a-z0-9_]{0,59}$/).optional().describe('Keys are unique in the org: give a new one if the original has a key'),
      },
      annotations: WRITE,
    },
    run(async (a: { template: string; project_id?: string; department_id?: string; name?: string; key?: string }) => {
      await checkDept(a.department_id);
      return templates.copy(a.template, { project_id: project(a.project_id), department_id: a.department_id, name: a.name, key: a.key });
    }),
  );

  server.registerTool(
    'update_template',
    {
      title: 'Update task type',
      description:
        'Change a task type: give only what to change, the rest is kept (fields is the whole new list). Existing tasks are not changed. ' +
        `Fails with version_conflict if someone else saved it in between: try again. ${deps.whoCanBuild}`,
      inputSchema: {
        template: z.string().describe('id or key'),
        ...Object.fromEntries(Object.entries(TemplateFields).map(([k, v]) => [k, (v as z.ZodType).optional()])),
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    run(async ({ template, ...patch }: { template: string } & Partial<TemplateInput>) => {
      const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<TemplateInput>;
      if (!Object.keys(clean).length) throw new ToolInputError('Nothing to update: give at least one field.');
      const cur = await templates.get(template);
      checkItemProject(cur.project_id, 'template');
      if (clean.project_id !== undefined && clean.project_id !== cur.project_id) checkItemProject(clean.project_id, 'template');
      checkPriority(clean.priority);
      await checkDept(clean.department_id);
      const next: TemplateInput = {
        name: cur.name, key: cur.key, project_id: cur.project_id, department_id: cur.department_id, title: cur.title, description: cur.description,
        priority: cur.priority, questions: cur.questions, escalation: cur.escalation, board_id: cur.board_id, fields: cur.fields, ...clean,
      };
      // moving to another project without a department: let the server pick that project's default
      if (clean.project_id !== undefined && clean.project_id !== cur.project_id && clean.department_id === undefined) next.department_id = null;
      return templates.update(cur.id, next, { ifMatch: cur.version });
    }),
  );

  server.registerTool(
    'delete_template',
    { title: 'Delete task type', description: `Delete a task type / template. Tasks already created keep their content. ${deps.whoCanBuild}`, inputSchema: { template: z.string().describe('id or key') }, annotations: DESTRUCTIVE },
    run(async (a: { template: string }) => {
      const cur = await templates.get(a.template);
      checkItemProject(cur.project_id, 'template');
      await templates.delete(cur.id);
      return { deleted: cur.id, key: cur.key, name: cur.name };
    }),
  );
}
