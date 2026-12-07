import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ActBellUser } from 'actbell';
import { describe, expect, it } from 'vitest';
import { createUserServer, loadSession, saveSession, type McpConfig } from '../src/index.js';

type Reply = { status?: number; body?: unknown };

/** Tiny fake of /auth/v1 + /app/v1 + /admin/v1. */
function fakeBackend(opts: { approveAfterPolls?: number; role?: string } = {}) {
  const calls: { method: string; path: string; body: any; auth?: string }[] = [];
  let polls = 0;
  let access = 'at_1';
  const f = async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname + u.search;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const auth = (init.headers as Record<string, string>).authorization;
    calls.push({ method: init.method!, path, body, auth });
    const reply = (r: Reply) => new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
    const tokens = { access_token: access, refresh_token: 'rt_1', org_id: 'org_1', session_id: 'ses_1', orgs: [{ id: 'org_1', name: 'O', role: opts.role ?? 'owner' }] };
    if (path === '/auth/v1/device/start') return reply({ status: 201, body: { request_id: 'lrq_1', poll_secret: 'lps_x', match_code: '42', expires_in: 120, poll_interval: 1 } });
    if (path === '/auth/v1/device/poll') return reply({ body: ++polls > (opts.approveAfterPolls ?? 1) ? { status: 'approved', ...tokens } : { status: 'pending' } });
    if (path === '/auth/v1/refresh') { access = 'at_2'; return reply({ body: { ...tokens, access_token: access } }); }
    if (auth !== `Bearer ${access}`) return reply({ status: 401, body: { title: 'Unauthorized', code: 'invalid_token' } });
    if (path === '/app/v1/me') return reply({ body: { user: { id: 'usr_1', email: 'a@b.co' }, orgs: tokens.orgs, org_id: 'org_1', role: opts.role ?? 'owner' } });
    if (path.startsWith('/app/v1/tasks/tsk_1/comments')) return reply({ body: { data: [{ text: 'c' }] } });
    if (path === '/app/v1/tasks/tsk_1/timeline') return reply({ body: { data: [{ kind: 'created' }] } });
    if (path === '/app/v1/tasks/tsk_1') return reply({ body: { id: 'tsk_1', project_id: 'prj_a', status: init.method === 'PATCH' ? body.status : 'open', title: 'Bug' } });
    if (path === '/admin/v1/api-keys' && init.method === 'POST') return reply({ status: 201, body: { id: 'key_1', key: 'tk_test_secret' } });
    if (path.startsWith('/admin/v1/stats')) return opts.role === 'member' ? reply({ status: 403, body: { title: 'Forbidden', code: 'insufficient_role', detail: 'ต้องเป็นผู้ดูแลระบบ' } }) : reply({ body: { totals: { created: 3 } } });
    return reply({ body: { ok: true, path } });
  };
  return { f: Object.assign(f, { calls }), calls };
}

async function connect(config: McpConfig = {}, backend = fakeBackend(), tokens?: { access_token: string; refresh_token: string }) {
  const user = new ActBellUser({ baseUrl: 'http://api.test/v1', fetch: backend.f, tokens, maxRetries: 0 });
  const server = createUserServer(user, { defaultProjectId: 'prj_a', ...config }, { email: 'a@b.co' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    let json;
    try { json = JSON.parse(r.content[0].text); } catch { /* text */ }
    return { isError: !!r.isError, text: r.content[0].text as string, json };
  };
  return { client, call, backend };
}

describe('user mode (sign in as me)', () => {
  it('tool sets grow with permission', async () => {
    const names = async (permissions: 'read' | 'write' | 'admin') => (await (await connect({ permissions })).client.listTools()).tools.map((t) => t.name);
    const read = await names('read');
    const write = await names('write');
    const admin = await names('admin');
    expect(read).toEqual(expect.arrayContaining(['sign_in', 'sign_in_status', 'list_tasks', 'get_task', 'get_report', 'list_signed_in_sessions']));
    expect(read).not.toContain('create_task');
    expect(write).toEqual(expect.arrayContaining(['create_task', 'update_task', 'acknowledge_task', 'press_task_button', 'add_comment', 'send_test_alert']));
    expect(write).not.toContain('create_api_key');
    expect(admin).toEqual(expect.arrayContaining([
      'create_project', 'update_project', 'add_project_members', 'update_member', 'invite_member', 'list_invites', 'revoke_invite',
      'list_ingest_links', 'create_ingest_link', 'revoke_ingest_link', 'list_api_keys', 'create_api_key', 'revoke_api_key',
      'list_escalation_policies', 'save_escalation_policy', 'set_project_default_policy', 'list_oncall_schedules', 'save_oncall_schedule',
      'who_is_on_call', 'sign_out_session',
      'create_template', 'update_template', 'delete_template', 'create_board', 'update_board', 'delete_board', 'validate_board',
    ]));
    expect(read).toEqual(expect.arrayContaining(['list_templates', 'get_template', 'list_boards', 'get_board', 'get_board_format']));
    // OAuth write scope cannot save templates/boards (backend needs actbell:admin + manager role)
    expect(write).not.toContain('create_board');
    expect(write).not.toContain('create_template');
  });

  it('builds boards through /app/v1 and creates tasks from a template', async () => {
    const { call, backend } = await connect({ permissions: 'admin' }, fakeBackend(), { access_token: 'at_1', refresh_token: 'rt_1' });
    const doc = { kind: 'board', schemaVersion: 2, name: 'D', widgets: [] };
    await call('create_board', { doc });
    await call('create_task', { template: 'machine_down', fields: { machine: 'P7' } });
    expect(backend.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /app/v1/boards/validate', 'POST /app/v1/boards', 'POST /app/v1/tasks']);
    expect(backend.calls[0]!.body).toEqual({ doc });
    expect(backend.calls[2]!.body).toEqual({ type: 'machine_down', fields: { machine: 'P7' }, project_id: 'prj_a' });
    expect((await call('create_task', {})).text).toContain('Give a title');
  });

  it('Flow v2: departments, copy, default board, button press', async () => {
    const names = async (permissions: 'read' | 'write' | 'admin') => (await (await connect({ permissions })).client.listTools()).tools.map((t) => t.name);
    expect(await names('read')).toEqual(expect.arrayContaining(['list_departments', 'get_board_data']));
    expect(await names('read')).not.toContain('press_board_button');
    expect(await names('write')).toContain('press_board_button');
    expect(await names('write')).not.toContain('create_department');
    expect(await names('admin')).toEqual(expect.arrayContaining(['create_department', 'update_department', 'set_department_members', 'delete_department', 'create_default_board', 'copy_template']));

    const { call, backend } = await connect({ permissions: 'admin' }, fakeBackend(), { access_token: 'at_1', refresh_token: 'rt_1' });
    await call('create_department', { name: 'ซ่อมบำรุง' });
    await call('set_department_members', { department_id: 'dep_1', members: [{ user_id: 'usr_2', role: 'lead' }] });
    await call('copy_template', { template: 'machine_down', department_id: 'dep_1', key: 'machine_down_l3' });
    await call('create_default_board', {});
    await call('press_board_button', { board_id: 'brd_1', widget_id: 'report_down', inputs: { machine: 'P7' } });
    await call('list_tasks', { department_id: 'dep_1', type: 'machine_down' });
    expect(backend.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /app/v1/projects/prj_a/departments',
      'PUT /app/v1/departments/dep_1/members',
      'POST /app/v1/templates/machine_down/copy',
      'POST /app/v1/projects/prj_a/default-board',
      'POST /app/v1/boards/brd_1/actions',
      'GET /app/v1/tasks?department_id=dep_1&type=machine_down',
    ]);
    expect(backend.calls[2]!.body).toEqual({ project_id: 'prj_a', department_id: 'dep_1', key: 'machine_down_l3' });
    expect(backend.calls[4]!.body).toEqual({ widget_id: 'report_down', inputs: { machine: 'P7' }, verification: 'none' });
  });

  it('a project limit also guards departments', async () => {
    const be = fakeBackend();
    const { call } = await connect({ permissions: 'admin', allowedProjects: ['prj_a'] }, be, { access_token: 'at_1', refresh_token: 'rt_1' });
    const r = await call('delete_department', { department_id: 'dep_other' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('not in the projects');
    expect(be.calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('sign_in shows the match code, then sign_in_status reports approved', async () => {
    const { call, backend } = await connect();
    const s = await call('sign_in');
    expect(s.json).toMatchObject({ status: 'waiting_for_phone', match_code: '42' });
    expect(backend.calls[0]!.body).toEqual({ email: 'a@b.co', device_name: 'ActBell MCP (AI agent)' });
    const st = await call('sign_in_status');
    expect(st.json).toMatchObject({ status: 'approved', role: 'owner', org_id: 'org_1' });
    expect((await call('whoami')).json.user.id).toBe('usr_1');
  }, 15_000);

  it('tools before sign-in explain what to do', async () => {
    const { call } = await connect();
    const r = await call('list_tasks');
    expect(r.isError).toBe(true);
    expect(r.text).toContain('sign_in');
  });

  it('coding-agent flow: read task with comments, set in_progress, comment, resolve', async () => {
    const { call, backend } = await connect({}, fakeBackend(), { access_token: 'at_1', refresh_token: 'rt_1' });
    const t = await call('get_task', { task_id: 'tsk_1' });
    expect(t.json).toMatchObject({ id: 'tsk_1', comments: [{ text: 'c' }], timeline: [{ kind: 'created' }] });
    expect((await call('update_task', { task_id: 'tsk_1', status: 'in_progress' })).json.status).toBe('in_progress');
    await call('add_comment', { task_id: 'tsk_1', text: 'PR #42' });
    expect((await call('update_task', { task_id: 'tsk_1', status: 'resolved', resolution_note: 'fixed' })).json.status).toBe('resolved');
    expect(backend.calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([{ status: 'in_progress' }, { status: 'resolved', resolution_note: 'fixed' }]);
  });

  it('refreshes an expired access token once', async () => {
    const { call, backend } = await connect({}, fakeBackend(), { access_token: 'at_old', refresh_token: 'rt_1' });
    expect((await call('whoami')).isError).toBe(false);
    expect(backend.calls.map((c) => c.path)).toEqual(['/app/v1/me', '/auth/v1/refresh', '/app/v1/me']);
  });

  it('server role is still enforced and explained', async () => {
    const { call } = await connect({ permissions: 'admin' }, fakeBackend({ role: 'member' }), { access_token: 'at_1', refresh_token: 'rt_1' });
    const r = await call('get_report');
    expect(r.isError).toBe(true);
    expect(r.text).toContain('insufficient_role');
    expect(r.text).toContain('role is too low');
  });

  it('guards: critical blocked, project allow-list, no project creation when limited', async () => {
    const { call, backend } = await connect({ permissions: 'admin', allowedProjects: ['prj_a'] }, fakeBackend(), { access_token: 'at_1', refresh_token: 'rt_1' });
    expect((await call('create_task', { title: 'x', priority: 'critical' })).text).toContain('critical');
    expect((await call('create_task', { title: 'x', project_id: 'prj_b' })).text).toContain('not allowed');
    expect((await call('create_project', { name: 'x' })).isError).toBe(true);
    expect((await call('create_api_key', { name: 'k', scopes: ['tasks:read'] })).text).toContain('project_ids');
    expect(backend.calls).toHaveLength(0);
    const k = await call('create_api_key', { name: 'k', scopes: ['tasks:read'], project_ids: ['prj_a'], mode: 'test' });
    expect(k.json.key).toBe('tk_test_secret');
  });

  it('session file is private and keyed by host', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'abmcp-'));
    const file = join(dir, 'sub', 's.json');
    await saveSession(file, 'api.actbell.com', { access_token: 'a', refresh_token: 'r', org_id: 'org_1', session_id: 'ses_1' });
    await saveSession(file, 'localhost:3000', { access_token: 'b', refresh_token: 'r2' });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await loadSession(file, 'api.actbell.com'))?.refresh_token).toBe('r');
    await saveSession(file, 'api.actbell.com', undefined);
    expect(Object.keys(JSON.parse(await readFile(file, 'utf8')))).toEqual(['localhost:3000']);
  });
});
