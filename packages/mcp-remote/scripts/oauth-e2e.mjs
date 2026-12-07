// Usage: MCP_URL=https://mcp.actbell.com/mcp API=https://api.actbell.com USER_TOKEN=<signed-in user access token> [SCOPE="actbell:read actbell:write"] node scripts/oauth-e2e.mjs
// Real MCP client (SDK) doing OAuth: discovery (RFC 9728/8414) → DCR → PKCE → consent (approved via API as the user) → token → tools → revoke.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
const MCP = process.env.MCP_URL, API = process.env.API, USER = process.env.USER_TOKEN, SCOPE = process.env.SCOPE ?? 'actbell:read actbell:write';
const store = {};
let pendingUrl;
const provider = {
  get redirectUrl() { return 'http://127.0.0.1:33418/callback'; },
  get clientMetadata() { return { client_name: 'E2E Test Client', redirect_uris: ['http://127.0.0.1:33418/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: SCOPE }; },
  clientInformation: () => store.client, saveClientInformation: (c) => { store.client = c; },
  tokens: () => store.tokens, saveTokens: (t) => { store.tokens = t; },
  saveCodeVerifier: (v) => { store.verifier = v; }, codeVerifier: () => store.verifier,
  redirectToAuthorization: (u) => { pendingUrl = u; },
};
const mk = () => new StreamableHTTPClientTransport(new URL(MCP), { authProvider: provider });
let t = mk(); let c = new Client({ name: 'e2e', version: '0' });
try { await c.connect(t); } catch (e) { if (!(e instanceof UnauthorizedError)) throw e; }
console.log('1. registered client:', store.client?.client_id, '| authorize →', pendingUrl.origin + pendingUrl.pathname, 'scope=', pendingUrl.searchParams.get('scope'), 'resource=', pendingUrl.searchParams.get('resource'));
const a = await fetch(pendingUrl, { redirect: 'manual' });
const consent = new URL(a.headers.get('location'));
const oar = consent.searchParams.get('request');
console.log('2. authorize 302 →', consent.origin + consent.pathname, oar);
const H = { authorization: `Bearer ${USER}`, 'content-type': 'application/json' };
const info = await (await fetch(`${API}/app/v1/oauth/requests/${oar}`, { headers: H })).json();
console.log('3. consent info:', JSON.stringify({ client: info.client?.name, redirect_host: info.redirect_host, scopes: info.scopes_requested, orgs: info.orgs?.length }));
const ap = await (await fetch(`${API}/app/v1/oauth/requests/${oar}/approve`, { method: 'POST', headers: H, body: JSON.stringify({ org_id: info.orgs[0].id, scopes: info.scopes_requested }) })).json();
const code = new URL(ap.redirect_to).searchParams.get('code');
console.log('4. approved → code', code?.slice(0, 8) + '…', 'iss=', new URL(ap.redirect_to).searchParams.get('iss'));
await t.finishAuth(code);
console.log('5. token scope:', store.tokens.scope, 'expires_in', store.tokens.expires_in);
t = mk(); c = new Client({ name: 'e2e', version: '0' }); await c.connect(t);
const tools = (await c.listTools()).tools.map((x) => x.name);
console.log('6. tools:', tools.length, tools.includes('create_task') ? 'has write' : 'read only', tools.includes('create_api_key') ? 'has admin' : 'no admin', tools.includes('sign_in') ? 'HAS sign_in (bad)' : 'no sign_in');
const call = async (n, a = {}) => { const r = await c.callTool({ name: n, arguments: a }); const txt = r.content[0].text; console.log(`   ${n}${r.isError ? ' ERROR' : ''}: ${txt.replace(/\s+/g, ' ').slice(0, 150)}`); try { return JSON.parse(txt); } catch { return txt; } };
await call('whoami');
const projects = await call('list_projects');
if (tools.includes('create_task')) {
  const tk = await call('create_task', { project_id: projects.data[0].id, title: 'งานจาก Claude ผ่าน OAuth' });
  await call('update_task', { task_id: tk.id, status: 'resolved', resolution_note: 'ok' });
  await call('get_task', { task_id: tk.id });
}
await call('get_report');
await call('list_signed_in_sessions');
// revoke
const rv = await fetch(`${API}/oauth/revoke`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: store.tokens.refresh_token, client_id: store.client.client_id }) });
console.log('7. revoke', rv.status);
await new Promise((r) => setTimeout(r, 31_000)); // MCP caches introspection 30 s
const r2 = await fetch(MCP, { method: 'POST', headers: { authorization: `Bearer ${store.tokens.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
console.log('8. after revoke + cache expiry:', r2.status, r2.headers.get('www-authenticate')?.slice(0, 80));
