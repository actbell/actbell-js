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
