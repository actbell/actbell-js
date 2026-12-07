# Changelog

## 0.1.0 (unreleased)

### actbell
- First SDK: alerts (trigger/acknowledge/resolve), tasks (create/list/iterate/get/update/acknowledge/resolve/cancel, comments, timeline), projects and members, webhook endpoints, ingest tokens (JSON and multipart image), `me()`.
- Typed errors from RFC 9457 problem details; retries with `Retry-After`; automatic `Idempotency-Key` on POST/PATCH.
- `verifyWebhook()` / `signWebhook()` (Standard Webhooks, Web Crypto).
- CLI: `actbell send | resolve | task | projects | whoami`.
- Experimental `templates` and `boards`.
- `ActBellUser`: act as a signed-in person (device login approved on the phone, auto refresh): projects, members, invites, ingest links, test alert, tasks, comments, timeline, sessions, admin (API keys, escalation policies, on-call, stats).

### @actbell/mcp
- stdio MCP server. API key mode (22 tools) and sign-in-as-me mode (37 tools) covering every app/console menu the API exposes.
- Permission levels read / write / admin, project allow-list, `critical` priority blocked by default, `work_on_task` prompt for coding agents.
