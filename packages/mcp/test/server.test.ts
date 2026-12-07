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
      'add_comment', 'create_board', 'create_task', 'create_template', 'get_board', 'get_project', 'get_task', 'get_task_timeline',
      'list_boards', 'list_members', 'list_projects', 'list_tasks', 'list_templates', 'publish_template_version', 'resolve_alert',
      'send_alert', 'update_task', 'whoami',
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
    const { call } = await connect({}, () => ({ status: 422, body: { title: 'Invalid board', status: 422, code: 'validation_error', errors: [{ pointer: '/widgets/0/url', message: 'ต้องเป็น https' }] } }));
    const r = await call('create_board', { name: 'Line 3', board: { widgets: [{ type: 'button', url: 'http://x' }] } });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('validation_error');
    expect(r.text).toContain('/widgets/0/url: ต้องเป็น https');
  });

  it('create_template merges definition with key and name', async () => {
    const { call, calls } = await connect({}, () => ({ status: 201, body: { key: 'machine_down', version: 1 } }));
    await call('create_template', { key: 'machine_down', name: 'Machine down', definition: { default_priority: 'high', key: 'ignored' } });
    expect(calls[0]!.path).toBe('/templates');
    expect(calls[0]!.body).toEqual({ default_priority: 'high', key: 'machine_down', name: 'Machine down' });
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

describe('experimental endpoints missing', () => {
  it('explains a bare 404 from templates/boards', async () => {
    const { call } = await connect({}, () => ({ status: 404, body: { message: 'Route POST:/v1/boards not found', error: 'Not Found', statusCode: 404 } }));
    const r = await call('create_board', { name: 'x', board: {} });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('not enabled on this ActBell server yet');
  });
});
