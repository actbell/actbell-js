import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ActBell, ActBellUser } from 'actbell';
import { describe, expect, it } from 'vitest';
import { createServer, createUserServer, type McpConfig } from '../src/index.js';

type Call = { method: string; path: string; body: unknown };

function backend(replies: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const f = async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname + u.search;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ method: init.method!, path, body });
    const key = `${init.method} ${u.pathname}`;
    const r = key in replies ? replies[key] : { ok: true };
    return new Response(r === null ? null : JSON.stringify(r), { status: r === null ? 204 : 200, headers: { 'content-type': 'application/json' } });
  };
  return { f, calls };
}

async function connectUser(config: McpConfig, b: ReturnType<typeof backend>) {
  const user = new ActBellUser({ baseUrl: 'http://api.test/v1', fetch: b.f, tokens: { access_token: 'at', refresh_token: 'rt' }, maxRetries: 0 });
  return link(createUserServer(user, { defaultProjectId: 'prj_a', ...config }, { email: 'a@b.co' }));
}

async function link(server: ReturnType<typeof createServer>) {
  const [a, c] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), client.connect(c)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    let json: any;
    try { json = JSON.parse(r.content[0].text); } catch { /* text */ }
    return { isError: !!r.isError, text: r.content[0].text as string, json };
  };
  return { client, call };
}

const WORK = {
  generated_at: '2026-12-20T00:00:00Z', total: 2, more: false, needs_ack: 1,
  data: [
    { id: 'tsk_1', number: 1, title: 'A', status: 'open', priority: 'high', project_id: 'prj_a', project_name: 'P', due_at: null, ack_token: 'SECRET' },
    { id: 'tsk_2', number: 2, title: 'B', status: 'in_progress', priority: 'normal', project_id: 'prj_other', project_name: 'Q', due_at: null, ack_token: null },
  ],
};

describe('MCP tools for the new API', () => {
  it('tool tiers: open work/summary read, attach write, remove member admin', async () => {
    const names = async (permissions: 'read' | 'write' | 'admin') => (await (await connectUser({ permissions }, backend())).client.listTools()).tools.map((t) => t.name);
    const [read, write, admin] = [await names('read'), await names('write'), await names('admin')];
    expect(read).toEqual(expect.arrayContaining(['my_open_work', 'task_summary']));
    expect(read).not.toContain('attach_file');
    expect(write).toContain('attach_file');
    expect(write).not.toContain('remove_project_member');
    expect(admin).toContain('remove_project_member');
  });

  it('my_open_work never shows ack tokens and respects the project allow-list', async () => {
    const b = backend({ 'GET /app/v1/widget/tasks': WORK });
    const { call } = await connectUser({ permissions: 'read', allowedProjects: ['prj_a'] }, b);
    const r = await call('my_open_work');
    expect(r.text).not.toContain('SECRET');
    expect(r.json.data.map((t: any) => t.id)).toEqual(['tsk_1']);
    expect(r.json.data[0]).not.toHaveProperty('ack_token');
  });

  it('task_summary passes the project', async () => {
    const b = backend({ 'GET /app/v1/tasks/summary': { me: { open: 3 }, first: null } });
    const { call } = await connectUser({ permissions: 'read' }, b);
    expect((await call('task_summary', { project_id: 'prj_a' })).json.me.open).toBe(3);
    expect(b.calls[0]!.path).toBe('/app/v1/tasks/summary?project_id=prj_a');
  });

  it('attach_file decodes base64 and uploads multipart; bad base64 refused', async () => {
    const b = backend({
      'GET /app/v1/tasks/tsk_1': { id: 'tsk_1', project_id: 'prj_a' },
      'POST /app/v1/tasks/tsk_1/attachments': { data: [{ id: 'att_1', filename: 'r.pdf', download_url: 'https://x/sig', download_url_expires_at: 'z' }] },
    });
    const { call } = await connectUser({ permissions: 'write' }, b);
    const r = await call('attach_file', { task_id: 'tsk_1', filename: 'r.pdf', content_base64: 'data:application/pdf;base64,' + Buffer.from('%PDF-1').toString('base64') });
    expect(r.isError).toBe(false);
    expect(r.json.data[0]).toEqual({ id: 'att_1', filename: 'r.pdf' });
    const file = (b.calls.at(-1)!.body as FormData).get('file') as File;
    expect([file.name, file.type, await file.text()]).toEqual(['r.pdf', 'application/pdf', '%PDF-1']);
    const bad = await call('attach_file', { task_id: 'tsk_1', filename: 'x', content_base64: '***' });
    expect(bad.isError).toBe(true);
  });

  it('remove_project_member calls DELETE and checks the allow-list', async () => {
    const b = backend({ 'DELETE /app/v1/projects/prj_a/members/usr_2': null });
    const { call } = await connectUser({ permissions: 'admin', allowedProjects: ['prj_a'] }, b);
    expect((await call('remove_project_member', { project_id: 'prj_a', user_id: 'usr_2' })).isError).toBe(false);
    expect((await call('remove_project_member', { project_id: 'prj_x', user_id: 'usr_2' })).isError).toBe(true);
    expect(b.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['DELETE /app/v1/projects/prj_a/members/usr_2']);
  });

  it('key mode: create_webhook accepts board.action_triggered', async () => {
    const b = backend({ 'POST /v1/webhooks': { id: 'wh_1', secret: 'whsec_x' } });
    const client = new ActBell({ apiKey: 'tk_test_x', baseUrl: 'http://api.test/v1', fetch: b.f, maxRetries: 0 });
    const { call } = await link(createServer(client, { permissions: 'admin', defaultProjectId: 'prj_a' }));
    const r = await call('create_webhook', { url: 'https://hooks.example.com/a', events: ['board.action_triggered'] });
    expect(r.isError).toBe(false);
    expect((b.calls[0]!.body as any).events).toEqual(['board.action_triggered']);
  });
});
