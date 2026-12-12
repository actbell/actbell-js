# @actbell/mcp-remote (private)

Hosted ActBell MCP server at **https://mcp.actbell.com/mcp** (Cloudflare Worker, Streamable HTTP, stateless).

- People: add the URL as a custom connector in Claude / ChatGPT / any MCP client, sign in with ActBell, approve. The
  agent then acts as you with the permissions you granted (`actbell:read`, `actbell:write`, `actbell:admin`).
- Integrations: send `Authorization: Bearer tk_live_...` (API key) instead.
- OAuth design: [OAUTH-SPEC.md](OAUTH-SPEC.md) (authorization server = api.actbell.com, consent page = app.actbell.com).

```bash
npm test -w @actbell/mcp-remote     # handler tests with a fake backend
npx wrangler dev                     # local
npx wrangler deploy                  # needs CLOUDFLARE_API_TOKEN
echo -n "$SECRET" | npx wrangler secret put MCP_INTROSPECTION_SECRET   # same value as backend env
```

## Token checks (behaviour to know)

- OAuth access tokens are checked with the backend's introspection endpoint and the answer is cached for up to
  **30 seconds** (never past the token's own expiry), at most 5000 tokens; when full, the oldest entries are dropped.
- So a token revoked in the app can keep working here for up to 30 s. If the API refuses it during that time, the
  server drops the cache entry and answers **HTTP 401** with `WWW-Authenticate`, so the MCP client signs in again.
- Internal failures answer HTTP 500 with a generic JSON-RPC error; details go to the Worker log only.
