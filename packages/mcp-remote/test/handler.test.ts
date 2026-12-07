import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it } from 'vitest';
import { createHandler, permissionFromScope, type Env } from '../src/handler.js';

const env: Env = { API_BASE_URL: 'https://api.test/v1', AUTH_SERVER: 'https://api.test', RESOURCE: 'https://mcp.test/mcp', MCP_INTROSPECTION_SECRET: 's3cret' };

/** Fake api.test: introspection + a few /app/v1 and /v1 routes. */
function backend(tokens: Record<string, { active: boolean; aud?: string; scope?: string; exp?: number }>) {
  const calls: { path: string; auth?: string; body?: string }[] = [];
  const f = async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const auth = (init.headers as Record<string, string>)?.authorization;
    calls.push({ path: u.pathname + u.search, auth, body: typeof init.body === 'string' ? init.body : undefined });
    const res = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/oauth/introspect') {
      if (auth !== 'Bearer s3cret') return res({ error: 'unauthorized' }, 401);
      const t = new URLSearchParams(init.body as string).get('token')!;
      return res(tokens[t] ?? { active: false });
    }
    if (u.pathname === '/.well-known/oauth-authorization-server') return res({ issuer: 'https://api.test', authorization_endpoint: 'https://api.test/oauth/authorize' });
    if (u.pathname === '/app/v1/me') return res({ user: { id: 'usr_1' }, orgs: [], org_id: 'org_1', role: 'owner' });
    if (u.pathname === '/v1/me') return res({ key_id: 'key_1', scopes: ['tasks:read'] });
    if (u.pathname === '/app/v1/tasks') return res({ data: [], has_more: false, next_cursor: null });
    return res({ error: 'nf' }, 404);
  };
  return Object.assign(f, { calls });
}

async function mcpClient(handler: ReturnType<typeof createHandler>, token?: string) {
  const transport = new StreamableHTTPClientTransport(new URL(env.RESOURCE), {
    fetch: (input, init) => handler(new Request(input as string, init), env),
    requestInit: token ? { headers: { authorization: `Bearer ${token}` } } : undefined,
  });
  const client = new Client({ name: 't', version: '0' });
  await client.connect(transport);
  return client;
}

describe('hosted MCP handler', () => {
  it('serves protected resource metadata (RFC 9728) on both well-known paths', async () => {
    const h = createHandler({ fetch: backend({}) });
    for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const r = await h(new Request(`https://mcp.test${p}`), env);
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ resource: env.RESOURCE, authorization_servers: ['https://api.test'], scopes_supported: ['actbell:read', 'actbell:write', 'actbell:admin'] });
      expect(r.headers.get('access-control-allow-origin')).toBe('*');
    }
  });

  it('proxies AS metadata for older clients', async () => {
    const h = createHandler({ fetch: backend({}) });
    const r = await h(new Request('https://mcp.test/.well-known/oauth-authorization-server'), env);
    expect((await r.json()).issuer).toBe('https://api.test');
  });

  it('401 with WWW-Authenticate when no or bad token', async () => {
    const h = createHandler({ fetch: backend({ bad: { active: false } }) });
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const r1 = await h(new Request(env.RESOURCE, { method: 'POST', body, headers: { 'content-type': 'application/json' } }), env);
    expect(r1.status).toBe(401);
    expect(r1.headers.get('www-authenticate')).toContain('resource_metadata="https://mcp.test/.well-known/oauth-protected-resource"');
    const r2 = await h(new Request(env.RESOURCE, { method: 'POST', body, headers: { authorization: 'Bearer bad', 'content-type': 'application/json' } }), env);
    expect(r2.status).toBe(401);
    expect(r2.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('rejects a token issued for another audience (no token passthrough)', async () => {
    const h = createHandler({ fetch: backend({ other: { active: true, aud: 'https://evil.test', scope: 'actbell:write' } }) });
    const r = await h(new Request(env.RESOURCE, { method: 'POST', body: '{}', headers: { authorization: 'Bearer other', 'content-type': 'application/json' } }), env);
    expect(r.status).toBe(401);
    expect(await r.text()).toContain('not issued for this MCP server');
  });

  it('OAuth token: tools follow the granted scope, calls go to the API as the person', async () => {
    const be = backend({ rd: { active: true, aud: env.RESOURCE, scope: 'actbell:read' }, ad: { active: true, aud: env.RESOURCE, scope: 'actbell:read actbell:write actbell:admin' } });
    const h = createHandler({ fetch: be });
    const reader = await mcpClient(h, 'rd');
    const rnames = (await reader.listTools()).tools.map((t) => t.name);
    expect(rnames).toContain('list_tasks');
    expect(rnames).not.toContain('create_task');
    expect(rnames).not.toContain('sign_in');
    expect(rnames).toEqual(expect.arrayContaining(['list_templates', 'list_boards', 'get_board_format']));
    expect(rnames).not.toContain('create_board');
    const admin = await mcpClient(h, 'ad');
    const anames = (await admin.listTools()).tools.map((t) => t.name);
    expect(anames).toEqual(expect.arrayContaining(['create_task', 'create_api_key', 'get_report', 'create_template', 'update_board', 'validate_board', 'copy_template', 'create_default_board', 'set_department_members']));
    const r: any = await admin.callTool({ name: 'whoami', arguments: {} });
    expect(JSON.parse(r.content[0].text).user.id).toBe('usr_1');
    expect(be.calls.find((c) => c.path === '/app/v1/me')!.auth).toBe('Bearer ad');
    // introspection is cached per token
    expect(be.calls.filter((c) => c.path === '/oauth/introspect' && c.body?.includes('token=ad')).length).toBe(1);
  });

  it('API key bearer uses the /v1 API-key tools', async () => {
    const be = backend({});
    const h = createHandler({ fetch: be });
    const c = await mcpClient(h, 'tk_test_abc');
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['send_alert', 'create_webhook']));
    const r: any = await c.callTool({ name: 'whoami', arguments: {} });
    expect(JSON.parse(r.content[0].text).key_id).toBe('key_1');
    expect(be.calls.some((x) => x.path === '/oauth/introspect')).toBe(false);
  });

  it('GET /mcp is 405 (stateless), CORS preflight ok, root explains usage', async () => {
    const h = createHandler({ fetch: backend({}) });
    expect((await h(new Request(env.RESOURCE), env)).status).toBe(405);
    const pre = await h(new Request(env.RESOURCE, { method: 'OPTIONS' }), env);
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-headers')).toContain('mcp-protocol-version');
    expect(await (await h(new Request('https://mcp.test/'), env)).text()).toContain('custom connector');
  });

  it('permissionFromScope', () => {
    expect(permissionFromScope('actbell:read')).toBe('read');
    expect(permissionFromScope('actbell:read actbell:write')).toBe('write');
    expect(permissionFromScope('actbell:admin')).toBe('admin');
    expect(permissionFromScope('openid')).toBeNull();
  });
});
