# ActBell OAuth for the remote MCP server (mcp.actbell.com)

Owner: MCP thread. Implementers: backend (authorization server), web (consent page).
Follows MCP authorization spec 2025-11-25 (OAuth 2.1 + PKCE, RFC 9728 protected resource metadata,
RFC 8414 AS metadata, Client ID Metadata Documents preferred, RFC 7591 dynamic registration kept for older clients).

## Parties
- Resource server: `https://mcp.actbell.com/mcp` (Cloudflare Worker, MCP thread). Serves
  `/.well-known/oauth-protected-resource` → `{ resource, authorization_servers: ["https://api.actbell.com"], scopes_supported, bearer_methods_supported: ["header"] }`.
  401 responses carry `WWW-Authenticate: Bearer resource_metadata="https://mcp.actbell.com/.well-known/oauth-protected-resource", scope="actbell:read actbell:write"`.
- Authorization server: `https://api.actbell.com` (backend).
- Consent UI: `https://app.actbell.com/oauth/consent` (web; user already signed in there).

## Scopes
| scope | allows (role is still checked) |
|---|---|
| `actbell:read` | GET on /app/v1 and /admin/v1 (admin GETs still need owner/admin role) |
| `actbell:write` | + task create/update/ack/actions/comments, test alert |
| `actbell:admin` | + projects, members, invites, ingest links, API keys, escalation, on-call (only grantable if role is owner/admin; manager may get it for manager-level routes) |
Default requested by clients: `actbell:read actbell:write`.

## Backend endpoints
1. `GET /.well-known/oauth-authorization-server` (RFC 8414):
   issuer `https://api.actbell.com`, authorization_endpoint `/oauth/authorize`, token_endpoint `/oauth/token`,
   registration_endpoint `/oauth/register`, revocation_endpoint `/oauth/revoke`, introspection_endpoint `/oauth/introspect`,
   response_types_supported `["code"]`, grant_types_supported `["authorization_code","refresh_token"]`,
   code_challenge_methods_supported `["S256"]`, token_endpoint_auth_methods_supported `["none"]`,
   scopes_supported (above), `client_id_metadata_document_supported: true`.
   (Also serve the same JSON at `/.well-known/openid-configuration` minus OIDC fields if cheap; clients try both.)
2. Clients:
   - CIMD: `client_id` is an https URL → GET it (SSRF guard: https, public IP, 5 s, ≤64 KB, cache ≤24 h), must contain `client_id` equal to the URL, `client_name`, `redirect_uris`; optional `logo_uri`, `client_uri`.
   - DCR `POST /oauth/register` (public clients only, `token_endpoint_auth_method: none`): store client_name, redirect_uris, logo/client uri; return `client_id` (`oac_...`). Rate-limit per IP.
   - redirect_uris: https, or http://localhost / http://127.0.0.1 any port (native clients). Exact match otherwise.
3. `GET /oauth/authorize?response_type=code&client_id&redirect_uri&code_challenge&code_challenge_method=S256&scope&state&resource`:
   validate client + redirect_uri; require PKCE S256; `resource` must be `https://mcp.actbell.com/mcp` (or absent → default it).
   On bad client/redirect: show plain error page (never redirect). Else store `oauth_requests` row (10 min) and 302 to
   `https://app.actbell.com/oauth/consent?request=oar_...`.
4. Consent API (user JWT, called by web):
   - `GET /app/v1/oauth/requests/{id}` → `{ id, client: {name, uri, logo_uri, verified_domain}, redirect_host, scopes_requested, orgs: [{id,name,role}], expires_at }`
   - `POST /app/v1/oauth/requests/{id}/approve { org_id, scopes }` → `{ redirect_to }` (= redirect_uri?code=...&state=...&iss=https://api.actbell.com). Scopes ⊆ requested, admin only if role allows. Code: single use, 60 s, bound to client, redirect_uri, PKCE, resource, user, org, scopes.
   - `POST /app/v1/oauth/requests/{id}/deny` → `{ redirect_to }` with `error=access_denied`.
5. `POST /oauth/token` (form-encoded, public client):
   - `grant_type=authorization_code` + code, redirect_uri, client_id, code_verifier (+ resource) → creates a **session** (method `oauth`, device_name = client name, e.g. "Claude", scopes, client_id) and returns
     `{ access_token, token_type: "Bearer", expires_in, refresh_token, scope }`. Access token = existing user JWT plus `aud: "https://mcp.actbell.com/mcp"`, `scope`, `cid`.
   - `grant_type=refresh_token` (rotating, reuse detection like /auth/v1/refresh; scope can only shrink).
   - Errors per RFC 6749 JSON (`invalid_grant`, `invalid_client`, ...).
6. `POST /oauth/revoke` (RFC 7009) → revokes the session.
7. `POST /oauth/introspect` (RFC 7662), auth: `Authorization: Bearer <MCP_INTROSPECTION_SECRET>` (shared secret, env on both sides) →
   `{ active, sub, org_id, role, scope, aud, client_id, client_name, sid, exp }`. The MCP worker checks `active` and `aud`.
8. `/app/v1` and `/admin/v1` accept OAuth access tokens (aud = MCP resource) and enforce `scope` as in the table. Ordinary app tokens (no `scope` claim) keep full rights.
9. `/app/v1/sessions` lists OAuth sessions (method `oauth`, device_name = client name) so the phone can cut them off.
10. CORS: `/oauth/token`, `/oauth/register`, `/.well-known/*` allow any origin (browser-based MCP clients).

## Web consent page (app.actbell.com/oauth/consent?request=oar_...)
- If not signed in: sign in first, then come back.
- Show: app name + logo + "verified domain" if CIMD, where it will send you back (redirect host), the org picker (if >1), the permissions in Thai (read / do work / change settings) with admin unchecked unless requested and allowed, warning that the AI acts in your name and you can sign it out any time in "อุปกรณ์ที่เข้าสู่ระบบ".
- Buttons: อนุญาต / ไม่อนุญาต → POST approve/deny → `location = redirect_to`.

## Test plan
MCP thread runs a scripted client: CIMD + DCR, authorize → consent (approve via API with a test user token) → token → MCP initialize/tools → refresh → revoke → 401. Also tested by adding the server in Claude (custom connector URL https://mcp.actbell.com/mcp).
