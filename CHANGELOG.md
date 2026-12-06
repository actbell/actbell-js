# Changelog

## 0.1.0 (unreleased)

### actbell
- First SDK: alerts (trigger/acknowledge/resolve), tasks (create/list/iterate/get/update/acknowledge/resolve/cancel, comments, timeline), projects and members, webhook endpoints, ingest tokens (JSON and multipart image), `me()`.
- Typed errors from RFC 9457 problem details; retries with `Retry-After`; automatic `Idempotency-Key` on POST/PATCH.
- `verifyWebhook()` / `signWebhook()` (Standard Webhooks, Web Crypto).
- CLI: `actbell send | resolve | task | projects | whoami`.
- Experimental `templates` and `boards`.

### @actbell/mcp
- stdio MCP server with 18 tools, read-only mode, project allow-list, `critical` priority blocked by default.
