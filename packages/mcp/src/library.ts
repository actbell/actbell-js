/**
 * Templates and Action Boards / dashboards: shared by API-key mode and "sign in as me" mode
 * (stdio and hosted). Board writes always run the server validator first and hand its report
 * back to the AI, so nothing is silently dropped.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BoardDoc, BoardKind, Boards, Template, TemplateInput, Templates } from 'actbell';
import { z } from 'zod';
import { DESTRUCTIVE, JsonObject, PriorityEnum, READ, ToolInputError, WRITE, fail, ok, run, type McpConfig } from './common.js';

export interface LibraryDeps {
  templates: Templates;
  boards: Boards;
  config: McpConfig;
  project: (id?: string) => string;
  checkPriority: <P extends 'critical' | 'high' | 'normal' | 'low' | undefined>(p: P) => P;
  /** Register create/update/delete/validate tools. */
  canBuild: boolean;
  /** Who may build, for tool descriptions. */
  whoCanBuild: string;
}

const KindEnum = z.enum(['action_board', 'dashboard']);
const EscalationStep = z.object({
  after_minutes: z.number().int().min(0).max(7 * 1440),
  action: z.enum(['push', 'ai_call', 'notify_supervisor', 'notify_oncall']),
});
const TemplateFields = {
  name: z.string().min(1).max(100).describe('Shown in the template picker'),
  key: z.string().regex(/^[a-z][a-z0-9_]{0,59}$/).nullable().optional().describe('Stable key, e.g. machine_down; tasks can use it as their type'),
  project_id: z.string().nullable().optional().describe('Leave out (or null) for an org-wide template'),
  title: z.string().min(1).max(200).describe('Task title; may use {{fields.x}}, e.g. "Machine {{fields.machine}} stopped"'),
  description: z.string().max(10000).nullable().optional(),
  priority: PriorityEnum.optional().describe('Default normal. critical rings through Do Not Disturb'),
  questions: z.array(z.string().min(1).max(300)).max(5).optional().describe('Up to 5 questions the assignee answers when closing'),
  escalation: z
    .array(EscalationStep)
    .max(10)
    .optional()
    .describe('Chase steps. push = assignees again; ai_call = ring assignees; notify_supervisor = their managers; notify_oncall = whoever is on duty'),
  board_id: z.string().nullable().optional().describe('Action Board to open from tasks of this template'),
};

export const BOARD_FORMAT = {
  summary:
    'A board is JSON, never code. kind "action_board" = a no-code mini app (buttons, toggles, forms; each press or Submit ' +
    'creates an Action Task that is chased like any task). kind "dashboard" = read-only screen (values, gauges, charts). ' +
    'The server keeps only what matches this format and drops the rest; validate_board shows exactly what it would drop.',
  top_level: {
    kind: '"action_board" | "dashboard"',
    schemaVersion: '1 (required)',
    name: 'text ≤ 80',
    description: 'text ≤ 500 (optional)',
    theme: '{ primary?, background?, accent?: "#RRGGBB", density?: "compact" | "comfortable" } (optional)',
    widgets: 'array, at most 40, shown top to bottom',
  },
  widget_common: {
    id: 'lowercase a-z 0-9 _, starts with a letter, ≤ 40, unique (needed to read form values)',
    type: 'one of the widget types below',
    visibleIf: '{ path, op: eq|neq|gt|gte|lt|lte|in|exists|empty, value? } show only when the condition holds',
    onUnavailable: '"grey" | "last_value" | "hide" when the data source is offline',
  },
  widget_types: {
    text: { text: 'text ≤ 500' },
    status: { label: 'label', value: 'binding', source: 'source' },
    value: { label: 'label', value: 'binding', unit: 'label', source: 'source' },
    gauge: { label: 'label', value: 'binding', min: 'number', max: 'number', source: 'source' },
    chart: { label: 'label', chart: 'line|bar|pie|area', range: '1h|24h|7d|30d', series: 'expression', source: 'source' },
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
    binding: '"{{name}}" or "{{a.b.c}}" only, or a number',
    source: '"{{source:name}}" — an admin maps the name to a real data source when importing',
    expression: 'JSONata-like, ≤ 500 chars, only $sum $count $average $max $min $round $floor $ceil $abs $string $number $boolean $substring $uppercase $lowercase $trim $contains $join $split $now $toMillis $fromMillis $map $filter $sort $reverse $distinct $keys $lookup $exists $formatNumber; no function definitions',
  },
  actions: {
    create_task: '{ type: "create_task", template?: "<template key>", args?: { name: value|"{{binding}}" } } — form values go with the task',
    command: '{ type: "command", command: "{{command:name}}", args? } — sends a command to another system through an org connector (an admin binds the name)',
    acknowledge: '{ type: "acknowledge" }',
    open_board: '{ type: "open_board", board: "<board key or id>" }',
    open_url: '{ type: "open_url", url: "https://public.example/..." } (https, no private IPs, no user:pass)',
    call_phone: '{ type: "call_phone", phone: "+66812345678" | "{{binding}}" } opens the phone dialer',
    call_user: '{ type: "call_user", args?: {...} }',
  },
  rules: [
    'Never put secrets, tokens, passwords, API keys or headers in a board: those keys are removed. Refer to connectors by name ({{connector:erp}}, {{command:open_gate}}, {{source:line3}}).',
    'No JavaScript, HTML or iframes. Text is always shown as text.',
    'Safety-critical machine commands (emergency stop) are never allowed from a board; the machine side decides.',
    'Limits: 256 KB, 40 widgets, 20 options, 30 form fields, nesting depth 12.',
    'Write labels in the language of the people who use the board (Thai for Thai teams).',
  ],
  example_action_board: {
    kind: 'action_board',
    schemaVersion: 1,
    name: 'ไลน์ 3 แจ้งซ่อม',
    theme: { primary: '#F59E0B', density: 'comfortable' },
    widgets: [
      { id: 'line_status', type: 'status', label: 'สถานะไลน์ 3', value: '{{line3.status}}', source: '{{source:line3}}', onUnavailable: 'grey' },
      {
        id: 'repair', type: 'form', label: 'แจ้งซ่อม', submit: 'ส่งแจ้งซ่อม',
        fields: [
          { id: 'machine', type: 'select', label: 'เครื่อง', options: [{ value: 'press_07', label: 'Press 07' }, { value: 'press_08', label: 'Press 08' }] },
          { id: 'detail', type: 'input', label: 'อาการ', input: 'text', required: true },
          { id: 'photo', type: 'input', label: 'รูป', input: 'photo' },
        ],
        action: { type: 'create_task', template: 'machine_down' },
      },
      { id: 'call_tech', type: 'button', label: 'โทรหาช่างเวร', style: 'default', action: { type: 'call_user' } },
    ],
  },
  example_dashboard: {
    kind: 'dashboard',
    schemaVersion: 1,
    name: 'ภาพรวมไลน์ 3',
    widgets: [
      { id: 'temp', type: 'gauge', label: 'อุณหภูมิ', value: '{{line3.temp}}', min: 0, max: 120, source: '{{source:line3}}' },
      { id: 'output', type: 'chart', label: 'ยอดผลิต', chart: 'bar', range: '24h', series: 'output', source: '{{source:line3}}' },
    ],
  },
};

const slimTemplate = (t: Template) => ({
  id: t.id, key: t.key, name: t.name, project_id: t.project_id, title: t.title, priority: t.priority,
  questions: t.questions?.length ?? 0, escalation_steps: t.escalation?.length ?? 0, board_id: t.board_id, version: t.version, updated_at: t.updated_at,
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
  const { templates, boards, config, project, checkPriority } = deps;
  const restricted = !!config.allowedProjects;
  /** Org-wide items (project_id null) are off-limits while the agent is limited to some projects. */
  const checkItemProject = (pid: string | null | undefined, what: string) => {
    if (!restricted) return;
    if (!pid) throw new ToolInputError(`This ${what} is org-wide; the MCP server is limited to projects ${config.allowedProjects!.join(', ')}.`);
    project(pid);
  };

  // ---------------- read
  server.registerTool(
    'list_templates',
    {
      title: 'List task templates',
      description: 'Task templates (org-wide, plus a project\'s own when project_id is given). A template fills title, priority, questions and chase steps of new tasks.',
      inputSchema: { project_id: z.string().optional() },
      annotations: READ,
    },
    run(async (a: { project_id?: string }) => {
      const r = await templates.list({ project_id: a.project_id ? project(a.project_id) : undefined });
      return { data: r.data.map(slimTemplate) };
    }),
  );

  server.registerTool(
    'get_template',
    { title: 'Get task template', description: 'One template in full, by id (tpl_...) or key.', inputSchema: { template: z.string().describe('id or key') }, annotations: READ },
    run(async (a: { template: string }) => {
      const t = await templates.get(a.template);
      if (t.project_id) checkItemProject(t.project_id, 'template');
      return t;
    }),
  );

  server.registerTool(
    'list_boards',
    {
      title: 'List Action Boards and dashboards',
      description: 'Action Boards (no-code mini apps with buttons and forms) and dashboards (read-only screens).',
      inputSchema: { kind: KindEnum.optional(), project_id: z.string().optional() },
      annotations: READ,
    },
    run(async (a: { kind?: BoardKind; project_id?: string }) => {
      const r = await boards.list({ kind: a.kind, project_id: a.project_id ? project(a.project_id) : undefined });
      return { data: r.data.map((b) => ({ id: b.id, kind: b.kind, name: b.name, project_id: b.project_id, widgets: b.doc?.widgets?.length ?? 0, version: b.version, updated_at: b.updated_at })) };
    }),
  );

  server.registerTool(
    'get_board',
    { title: 'Get board', description: 'One Action Board or dashboard with its full JSON doc (edit it and pass it to update_board).', inputSchema: { board_id: z.string() }, annotations: READ },
    run(async (a: { board_id: string }) => {
      const b = await boards.get(a.board_id);
      if (b.project_id) checkItemProject(b.project_id, 'board');
      return b;
    }),
  );

  server.registerTool(
    'get_board_format',
    {
      title: 'Board JSON format',
      description: 'The JSON format of Action Boards and dashboards: widget types, actions, bindings, limits, safety rules and two examples. Read this before writing a board.',
      inputSchema: {},
      annotations: { ...READ, openWorldHint: false },
    },
    async () => ok(BOARD_FORMAT),
  );

  if (!deps.canBuild) return;

  // ---------------- build (validate first, report back)
  const validate = async (doc: BoardDoc, kind?: BoardKind) => boards.validate(doc, kind ?? (doc.kind as BoardKind | undefined));

  server.registerTool(
    'validate_board',
    {
      title: 'Check a board',
      description:
        'Check a board doc without saving: returns ok, the cleaned doc, and every part that would be removed or changed with the reason. ' +
        'removed = 0 means it is valid as written.',
      inputSchema: { doc: JsonObject.describe('Board JSON, see get_board_format'), kind: KindEnum.optional() },
      annotations: { ...READ, idempotentHint: true },
    },
    run(async (a: { doc: unknown; kind?: BoardKind }) => validate(docOf(a.doc), a.kind)),
  );

  /** Validate, refuse with the report unless clean (or accept_changes), then save. */
  const saveBoard = async (a: { doc: unknown; kind?: BoardKind; project_id?: string | null; accept_changes?: boolean }, existing?: { id: string; version: number }) => {
    const doc = docOf(a.doc);
    const v = await validate(doc, a.kind);
    if (!v.ok || (v.removed > 0 && !a.accept_changes)) {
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
    const body = { doc, kind: a.kind, project_id: a.project_id };
    const b = existing ? await boards.update(existing.id, body, { ifMatch: existing.version }) : await boards.create(body);
    return ok({ saved: true, id: b.id, kind: b.kind, name: b.name, project_id: b.project_id, version: b.version, changed_by_server: b.sanitize_report ?? v.report });
  };

  server.registerTool(
    'create_board',
    {
      title: 'Create Action Board or dashboard',
      description:
        'Create an Action Board (no-code mini app: buttons, toggles, forms; each press or Submit creates an Action Task) or a dashboard. ' +
        'Call get_board_format first. The doc is checked first: if the server would drop anything you get the list back and nothing is saved, ' +
        `unless accept_changes is true. ${deps.whoCanBuild}`,
      inputSchema: {
        doc: JsonObject.describe('Board JSON (kind, schemaVersion 1, name, theme, widgets)'),
        kind: KindEnum.optional().describe('Default: doc.kind, else action_board'),
        project_id: z.string().optional().describe('Leave out for an org-wide board'),
        accept_changes: z.boolean().optional().describe('Save even if the server has to remove parts (default false)'),
      },
      annotations: WRITE,
    },
    async (a: { doc: unknown; kind?: BoardKind; project_id?: string; accept_changes?: boolean }) => {
      try {
        if (restricted && !a.project_id) throw new ToolInputError(`Set project_id (allowed: ${config.allowedProjects!.join(', ')})`);
        return await saveBoard({ ...a, project_id: a.project_id ? project(a.project_id) : undefined });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'update_board',
    {
      title: 'Update Action Board or dashboard',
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
        return await saveBoard({ doc: a.doc, kind: cur.kind, project_id: pid, accept_changes: a.accept_changes }, { id: cur.id, version: cur.version });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'delete_board',
    { title: 'Delete board', description: `Delete an Action Board or dashboard. Templates that open it lose the link. ${deps.whoCanBuild}`, inputSchema: { board_id: z.string() }, annotations: DESTRUCTIVE },
    run(async (a: { board_id: string }) => {
      const cur = await boards.get(a.board_id);
      checkItemProject(cur.project_id, 'board');
      await boards.delete(cur.id);
      return { deleted: cur.id, name: cur.name };
    }),
  );

  server.registerTool(
    'create_template',
    {
      title: 'Create task template',
      description:
        'Create a task template. New tasks with type = its key (or id) get its title, description, priority, questions and chase steps. ' +
        `Never put secrets or internal URLs in a template. ${deps.whoCanBuild}`,
      inputSchema: TemplateFields,
      annotations: WRITE,
    },
    run(async (a: TemplateInput) => {
      if (restricted && !a.project_id) throw new ToolInputError(`Set project_id (allowed: ${config.allowedProjects!.join(', ')})`);
      return templates.create({ ...a, project_id: a.project_id ? project(a.project_id) : a.project_id, priority: checkPriority(a.priority) });
    }),
  );

  server.registerTool(
    'update_template',
    {
      title: 'Update task template',
      description:
        'Change a template: give only the fields to change, the rest is kept. Existing tasks are not changed. ' +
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
      const next: TemplateInput = {
        name: cur.name, key: cur.key, project_id: cur.project_id, title: cur.title, description: cur.description,
        priority: cur.priority, questions: cur.questions, escalation: cur.escalation, board_id: cur.board_id, ...clean,
      };
      return templates.update(cur.id, next, { ifMatch: cur.version });
    }),
  );

  server.registerTool(
    'delete_template',
    { title: 'Delete task template', description: `Delete a template. Tasks already created keep their content. ${deps.whoCanBuild}`, inputSchema: { template: z.string().describe('id or key') }, annotations: DESTRUCTIVE },
    run(async (a: { template: string }) => {
      const cur = await templates.get(a.template);
      checkItemProject(cur.project_id, 'template');
      await templates.delete(cur.id);
      return { deleted: cur.id, key: cur.key, name: cur.name };
    }),
  );
}
