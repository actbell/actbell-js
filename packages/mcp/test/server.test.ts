import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ActBell } from 'actbell';
import { describe, expect, it } from 'vitest';
import { configFromEnv, createServer, type McpConfig } from '../src/index.js';

type Reply = { status?: number; body?: unknown };

function fakeFetch(route: (method: string, path: string, body: any) => Reply) {
  const calls: { method: string; path: string; body: any; headers: Record<string, string> }[] = [];
  const f = async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const path = u.pathname.replace(/^\/v1/, '') + u.search;
    calls.push({ method: init.method!, path, body, headers: init.headers as Record<string, string> });
    const r = route(init.method!, path, body);
    const status = r.status ?? 200;
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status, headers: { 'content-type': 'application/json' } });
  };
  return Object.assign(f, { calls });
}

const TASK = { id: 'tsk_1', number: 3, project_id: 'prj_a', title: 'Pump', status: 'open', priority: 'high', assignees: [{ name: 'Somchai' }], app_url: 'https://app.actbell.com/t/tsk_1', updated_at: 'x', due_at: null, dedup_key: null };

async function connect(config: McpConfig = {}, route: (m: string, p: string, b: any) => Reply = () => ({ body: {} })) {
  const f = fakeFetch(route);
  const server = createServer(new ActBell({ apiKey: 'tk_test_x', fetch: f, maxRetries: 0 }), { defaultProjectId: 'prj_a', ...config });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { isError: !!r.isError, text: r.content[0].text as string, json: (() => { try { return JSON.parse(r.content[0].text); } catch { return undefined; } })() };
  };
  return { client, call, calls: f.calls };
}

describe('mcp server', () => {
  it('lists read + write tools with annotations', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'add_comment', 'copy_template', 'create_board', 'create_task', 'create_template', 'delete_board', 'delete_template', 'get_board',
      'get_board_data', 'get_board_format', 'get_project', 'get_task', 'get_task_timeline', 'get_template', 'list_boards', 'list_departments',
      'list_members', 'list_projects', 'list_tasks', 'list_templates', 'resolve_alert', 'send_alert', 'update_board', 'update_task',
      'update_template', 'validate_board', 'whoami',
    ]);
    expect(tools.find((t) => t.name === 'whoami')!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === 'send_alert')!.annotations?.readOnlyHint).toBe(false);
  });

  it('admin permission adds webhook tools and the work_on_task prompt exists', async () => {
    const { client } = await connect({ permissions: 'admin' });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['create_webhook', 'delete_webhook', 'test_webhook', 'list_webhooks']));
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    expect(prompts).toContain('work_on_task');
    const p = await client.getPrompt({ name: 'work_on_task', arguments: { task_id: 'tsk_1' } });
    expect((p.messages[0]!.content as any).text).toContain('in_progress');
  });

  it('get_task includes comments and timeline', async () => {
    const { call } = await connect({}, (m, p) => (p.endsWith('/comments?limit=50') ? { body: { data: [{ text: 'hi' }] } } : p.endsWith('/timeline') ? { body: { data: [{ kind: 'created' }] } } : { body: TASK }));
    const r = await call('get_task', { task_id: 'tsk_1' });
    expect(r.json.comments).toEqual([{ text: 'hi' }]);
    expect(r.json.timeline).toEqual([{ kind: 'created' }]);
  });

  it('read-only mode hides write tools', async () => {
    const { client } = await connect({ readOnly: true });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('send_alert');
    expect(names).toContain('list_tasks');
  });

  it('send_alert posts to /alerts with default project and source mcp', async () => {
    const { call, calls } = await connect({}, () => ({ status: 202, body: { status: 'accepted', event_id: 'evt_1', dedup_key: 'k', task_id: 'tsk_1', deduplicated: false } }));
    const r = await call('send_alert', { title: 'Overheat', priority: 'high', dedup_key: 'line2/p07', assignees: [{ external_id: 'EMP-1' }] });
    expect(r.isError).toBe(false);
    expect(r.json.task_id).toBe('tsk_1');
    expect(calls[0]!.path).toBe('/alerts');
    expect(calls[0]!.body).toMatchObject({ project_id: 'prj_a', event_action: 'trigger', title: 'Overheat', dedup_key: 'line2/p07', source: { system: 'mcp' }, route: { assignees: [{ external_id: 'EMP-1' }] } });
  });

  it('blocks critical priority unless allowed', async () => {
    const blocked = await connect();
    const r = await blocked.call('send_alert', { title: 'Fire', priority: 'critical' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('ACTBELL_MCP_ALLOW_CRITICAL');
    expect(blocked.calls).toHaveLength(0);
    const allowed = await connect({ allowCritical: true }, () => ({ status: 202, body: { status: 'accepted' } }));
    expect((await allowed.call('send_alert', { title: 'Fire', priority: 'critical' })).isError).toBe(false);
  });

  it('enforces the project allow-list, including for existing tasks', async () => {
    const { call, calls } = await connect({ allowedProjects: ['prj_a'] }, (m, p) => (p.startsWith('/tasks/tsk_other') ? { body: { ...TASK, id: 'tsk_other', project_id: 'prj_b' } } : { body: TASK }));
    expect((await call('create_task', { title: 'x', project_id: 'prj_b' })).text).toContain('not allowed');
    expect(calls).toHaveLength(0);
    const r = await call('update_task', { task_id: 'tsk_other', status: 'resolved' });
    expect(r.isError).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['GET']); // no PATCH sent
  });

  it('create_task returns a short summary', async () => {
    const { call, calls } = await connect({}, () => ({ status: 201, body: TASK }));
    const r = await call('create_task', { title: 'Pump', assignees: [{ email: 'a@b.co' }], source_ref: 'crm-9' });
    expect(r.json).toEqual({ id: 'tsk_1', number: 3, status: 'open', priority: 'high', app_url: TASK.app_url });
    expect(calls[0]!.body.source).toEqual({ system: 'mcp', ref: 'crm-9' });
  });

  it('list_tasks defaults to unfinished statuses and trims output', async () => {
    const { call, calls } = await connect({}, () => ({ body: { data: [TASK], has_more: false, next_cursor: null } }));
    const r = await call('list_tasks');
    expect(decodeURIComponent(calls[0]!.path)).toContain('status=open,acknowledged,in_progress,waiting');
    expect(r.json.data[0]).toMatchObject({ id: 'tsk_1', assignees: ['Somchai'] });
  });

  it('update_task needs at least one field', async () => {
    const { call } = await connect();
    expect((await call('update_task', { task_id: 'tsk_1' })).text).toContain('Nothing to update');
  });

  it('turns 422 problem details into a readable error for the agent', async () => {
    const { call } = await connect({}, () => ({ status: 422, body: { title: 'Invalid', status: 422, code: 'validation_error', errors: [{ pointer: '/key', message: 'key ต้องเป็นอักษรเล็ก' }] } }));
    const r = await call('create_template', { name: 'Machine down', title: 'x', key: 'machine_down' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('validation_error');
    expect(r.text).toContain('/key: key ต้องเป็นอักษรเล็ก');
  });

  it('configFromEnv', () => {
    expect(configFromEnv({ ACTBELL_MCP_READ_ONLY: '1', ACTBELL_MCP_PROJECTS: 'a, b', ACTBELL_MCP_ALLOW_CRITICAL: 'true', ACTBELL_PROJECT_ID: 'a' })).toEqual({
      permissions: 'read', allowCritical: true, allowedProjects: ['a', 'b'], defaultProjectId: 'a',
    });
    expect(configFromEnv({ ACTBELL_MCP_PERMISSIONS: 'admin' }).permissions).toBe('admin');
    expect(configFromEnv({})).toEqual({ permissions: 'write', allowCritical: false, allowedProjects: undefined, defaultProjectId: undefined });
    expect(() => configFromEnv({ ACTBELL_MCP_PERMISSIONS: 'root' })).toThrow();
  });
});

const TPL = { id: 'tpl_1', key: 'machine_down', name: 'Machine down', project_id: 'prj_a', title: 'Machine {{fields.machine}} down', description: null, priority: 'high', questions: ['Cause?'], escalation: [{ after_minutes: 0, action: 'push' }], board_id: null, version: 4, created_at: 'x', updated_at: 'y' };
const BOARD = { id: 'brd_1', kind: 'board', name: 'Line 3', project_id: 'prj_a', doc: { kind: 'board', schemaVersion: 2, name: 'Line 3', widgets: [] }, version: 2, created_at: 'x', updated_at: 'y' };
const DOC = { kind: 'board', schemaVersion: 2, name: 'Line 3', widgets: [{ id: 'go', type: 'button', label: 'Go', action: { type: 'acknowledge' } }] };

function library(validation: { ok: boolean; removed: number; report?: unknown[] }) {
  return (m: string, p: string, b: any): Reply => {
    if (p === '/boards/validate') return { body: { ok: validation.ok, doc: b.doc, removed: validation.removed, report: validation.report ?? [], summary: 'สรุป' } };
    if (p.startsWith('/boards/brd_1') && m === 'GET') return { body: BOARD };
    if (p.startsWith('/boards')) return m === 'DELETE' ? { status: 204 } : { status: m === 'POST' ? 201 : 200, body: { ...BOARD, version: m === 'PUT' ? 3 : 1, sanitize_report: [] } };
    if (p.startsWith('/templates/') && m === 'GET') return { body: TPL };
    if (p.startsWith('/templates')) return m === 'DELETE' ? { status: 204 } : { status: m === 'POST' ? 201 : 200, body: { ...TPL, ...b, version: 5 } };
    return { body: {} };
  };
}

describe('templates and boards', () => {
  it('create_board refuses when the validator would drop parts, and nothing is saved', async () => {
    const report = [{ path: '$.widgets[0].onClick', code: 'unknown_field', message: 'ช่อง "onClick" ไม่อยู่ในรูปแบบ ถูกตัดออก' }];
    const { call, calls } = await connect({}, library({ ok: true, removed: 1, report }));
    const r = await call('create_board', { doc: DOC });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('onClick');
    expect(r.text).toContain('accept_changes');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /boards/validate']);
    expect(calls[0]!.body).toEqual({ doc: DOC });
  });

  it('create_board saves a clean doc, or a cleaned one with accept_changes', async () => {
    const clean = await connect({}, library({ ok: true, removed: 0 }));
    const r = await clean.call('create_board', { doc: DOC, project_id: 'prj_a' });
    expect(r.json).toMatchObject({ saved: true, id: 'brd_1', version: 1 });
    expect(clean.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /boards/validate', 'POST /boards']);
    expect(clean.calls[1]!.body).toEqual({ doc: DOC, project_id: 'prj_a' });

    const dirty = await connect({}, library({ ok: true, removed: 2 }));
    expect((await dirty.call('create_board', { doc: DOC, accept_changes: true })).json.saved).toBe(true);

    const broken = await connect({}, library({ ok: false, removed: 1, report: [{ path: '$', code: 'not_object', message: 'x' }] }));
    const b = await broken.call('create_board', { doc: DOC, accept_changes: true });
    expect(b.isError).toBe(true);
    expect(b.text).toContain('cannot be saved');
  });

  it('update_board sends If-Match with the version it read', async () => {
    const { call, calls } = await connect({}, library({ ok: true, removed: 0 }));
    const r = await call('update_board', { board_id: 'brd_1', doc: DOC });
    expect(r.json).toMatchObject({ saved: true, version: 3 });
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.path).toBe('/boards/brd_1');
    expect(put.headers['if-match']).toBe('"2"');
    expect(put.body).toEqual({ doc: DOC, project_id: 'prj_a' });
  });

  it('update_template keeps fields it was not given', async () => {
    const { call, calls } = await connect({}, library({ ok: true, removed: 0 }));
    const r = await call('update_template', { template: 'machine_down', priority: 'normal' });
    expect(r.json.version).toBe(5);
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.path).toBe('/templates/tpl_1');
    expect(put.headers['if-match']).toBe('"4"');
    expect(put.body).toMatchObject({ name: 'Machine down', key: 'machine_down', title: TPL.title, questions: ['Cause?'], priority: 'normal', escalation: TPL.escalation });
  });

  it('respects critical and project limits', async () => {
    const { call, calls } = await connect({ allowedProjects: ['prj_a'] }, library({ ok: true, removed: 0 }));
    expect((await call('create_template', { name: 'x', title: 'x', priority: 'critical', project_id: 'prj_a' })).text).toContain('critical');
    expect((await call('create_template', { name: 'x', title: 'x' })).text).toContain('Set project_id');
    expect((await call('create_board', { doc: DOC, project_id: 'prj_b' })).text).toContain('not allowed');
    expect(calls).toHaveLength(0);
  });

  it('get_board_format has examples that are valid JSON objects; delete_template deletes by id', async () => {
    const { call, calls } = await connect({}, library({ ok: true, removed: 0 }));
    const f = await call('get_board_format');
    expect(f.json.example).toMatchObject({ kind: 'board', schemaVersion: 2 });
    expect(f.json.actions.command).toContain('{{command:');
    const d = await call('delete_template', { template: 'machine_down' });
    expect(d.json).toEqual({ deleted: 'tpl_1', key: 'machine_down', name: 'Machine down' });
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/templates/tpl_1' });
  });

  it('read-only mode keeps reading tools only', async () => {
    const { client } = await connect({ permissions: 'read' });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['list_templates', 'get_template', 'list_boards', 'get_board', 'get_board_format']));
    expect(names).not.toContain('validate_board');
    expect(names).not.toContain('create_board');
  });
});
