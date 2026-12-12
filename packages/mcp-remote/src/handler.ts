/**
 * Hosted ActBell MCP (Streamable HTTP, stateless).
 *
 * Auth on /mcp:
 *  - `Authorization: Bearer tk_live_...|tk_test_...` → API key mode (scopes of the key).
 *  - any other bearer → OAuth access token issued by api.actbell.com for this resource; checked with
 *    token introspection (RFC 7662), then the agent acts as that person with the granted scope.
 *  - none / invalid → 401 + WWW-Authenticate pointing at the protected resource metadata (RFC 9728).
 */
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createServer, createUserServer, type Permission } from '@actbell/mcp';
import { ActBell, ActBellUser, type FetchLike } from 'actbell';

export interface Env {
  API_BASE_URL: string;
  AUTH_SERVER: string;
  RESOURCE: string;
  MCP_INTROSPECTION_SECRET?: string;
}

export interface Introspection {
  active: boolean;
  aud?: string | string[];
  scope?: string;
  sub?: string;
  org_id?: string;
  client_id?: string;
  client_name?: string;
  exp?: number;
}

export const SCOPES = ['actbell:read', 'actbell:write', 'actbell:admin'] as const;

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-session-id, mcp-protocol-version, last-event-id',
  'access-control-expose-headers': 'mcp-session-id, www-authenticate',
  'access-control-max-age': '86400',
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), { status, headers: { 'content-type': 'application/json', ...CORS, ...headers } });
}

export function permissionFromScope(scope: string | undefined): Permission | null {
  const s = new Set((scope ?? '').split(/\s+/).filter(Boolean));
  if (s.has('actbell:admin')) return 'admin';
  if (s.has('actbell:write')) return 'write';
  if (s.has('actbell:read')) return 'read';
  return null;
}

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const CACHE_MS = 30_000;
const CACHE_MAX = 5000;

export function createHandler(opts: { fetch?: FetchLike; now?: () => number } = {}) {
  const doFetch: FetchLike = opts.fetch ?? ((u, i) => fetch(u, i));
  const now = opts.now ?? (() => Date.now());
  const cache = new Map<string, { value: Introspection; until: number }>();

  const metadataUrl = (env: Env) => `${new URL(env.RESOURCE).origin}/.well-known/oauth-protected-resource`;
  const unauthorized = (env: Env, error?: string, description?: string, status = 401) =>
    json(
      { error: error ?? 'unauthorized', error_description: description ?? 'Sign in to ActBell to use this MCP server.' },
      status,
      {
        'www-authenticate':
          `Bearer resource_metadata="${metadataUrl(env)}", scope="actbell:read actbell:write"` +
          (error ? `, error="${error}"` : '') +
          (description ? `, error_description="${description.replace(/"/g, "'")}"` : ''),
      },
    );

  async function introspect(env: Env, token: string): Promise<Introspection | null> {
    if (!env.MCP_INTROSPECTION_SECRET) return null;
    const key = await sha256(token);
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.value;
    const res = await doFetch(`${env.AUTH_SERVER}/oauth/introspect`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.MCP_INTROSPECTION_SECRET}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, token_type_hint: 'access_token' }).toString(),
    }).catch(() => null);
    if (!res || !res.ok) return null;
    const value = (await res.json()) as Introspection;
    // Short cache; never past the token's own expiry. Accepted trade-off (R2-63): a revoked token can keep working
    // here for up to CACHE_MS, unless the API refuses it first (then the entry is dropped at once, see serveMcp).
    const until = Math.min(now() + CACHE_MS, value.exp ? value.exp * 1000 : now() + CACHE_MS);
    // full: drop the oldest entries (Map keeps insertion order) instead of the whole cache
    while (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
    cache.set(key, { value, until });
    return value;
  }

  async function serveMcp(req: Request, env: Env): Promise<Response> {
    const auth = req.headers.get('authorization') ?? '';
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (!m) return unauthorized(env);
    const token = m[1]!.trim();

    let server;
    let refused = false;
    if (/^tk_(live|test)_/.test(token)) {
      server = createServer(new ActBell({ apiKey: token, baseUrl: env.API_BASE_URL, fetch: doFetch, maxRetries: 1 }), {
        permissions: 'admin', // the key's own scopes are the limit
      });
    } else {
      const info = await introspect(env, token);
      if (!info || !info.active) return unauthorized(env, 'invalid_token', 'The access token is invalid, expired or revoked.');
      const aud = Array.isArray(info.aud) ? info.aud : info.aud ? [info.aud] : [];
      if (!aud.includes(env.RESOURCE)) return unauthorized(env, 'invalid_token', 'The access token was not issued for this MCP server.');
      const permission = permissionFromScope(info.scope);
      if (!permission) return unauthorized(env, 'insufficient_scope', 'Token has no ActBell scope.', 403);
      // R2-64: if the API refuses this token mid-call (logged out, revoked), answer HTTP 401 instead of a tool error,
      // so the MCP client runs its sign-in again
      const userFetch: FetchLike = async (u, i) => {
        const r = await doFetch(u, i);
        if (r.status === 401) refused = true;
        return r;
      };
      const user = new ActBellUser({ baseUrl: env.API_BASE_URL, fetch: userFetch, tokens: { access_token: token, refresh_token: '' }, maxRetries: 1 });
      server = createUserServer(user, { permissions: permission }, { remote: true });
    }

    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    const res = await transport.handleRequest(req);
    if (refused) {
      cache.delete(await sha256(token));
      return unauthorized(env, 'invalid_token', 'The access token is no longer valid. Sign in again.');
    }
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
    return new Response(res.body, { status: res.status, headers });
  }

  return async function handle(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return json({
        resource: env.RESOURCE,
        authorization_servers: [env.AUTH_SERVER],
        scopes_supported: [...SCOPES],
        bearer_methods_supported: ['header'],
        resource_name: 'ActBell',
        resource_documentation: 'https://github.com/actbell/actbell-js/tree/main/packages/mcp',
      }, 200, { 'cache-control': 'public, max-age=3600' });
    }

    // Older clients (spec 2025-03-26) look for AS metadata on the MCP origin: hand them the real one.
    if (url.pathname === '/.well-known/oauth-authorization-server' || url.pathname === '/.well-known/openid-configuration') {
      const r = await doFetch(`${env.AUTH_SERVER}/.well-known/oauth-authorization-server`, { method: 'GET', headers: { accept: 'application/json' } }).catch(() => null);
      if (!r || !r.ok) return json({ error: 'temporarily_unavailable', error_description: 'Authorization server metadata not available yet.' }, 503);
      return json(await r.json(), 200, { 'cache-control': 'public, max-age=300' });
    }

    if (url.pathname === '/mcp') {
      if (req.method === 'GET' || req.method === 'DELETE') {
        // Stateless server: no server-initiated stream, no sessions to delete.
        return json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: use POST' }, id: null }, 405, { allow: 'POST, OPTIONS' });
      }
      try {
        return await serveMcp(req, env);
      } catch (e) {
        // R2-62: details go to the log only
        console.error('mcp request failed', e);
        return json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }, 500);
      }
    }

    if (url.pathname === '/' || url.pathname === '') {
      return new Response(
        `ActBell MCP server\n\nAdd this URL as a custom connector in Claude, ChatGPT or any MCP client:\n  ${env.RESOURCE}\n\n` +
          `You sign in with your ActBell account (no API key needed). Integrations can use an API key as Bearer token instead.\n` +
          `Docs: https://github.com/actbell/actbell-js/tree/main/packages/mcp\n`,
        { headers: { 'content-type': 'text/plain; charset=utf-8', ...CORS } },
      );
    }
    return json({ error: 'not_found' }, 404);
  };
}
