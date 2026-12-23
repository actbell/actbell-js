# Changelog

## 0.1.0 (unreleased)

### Update to backend main after the scale plan (20 Dec 2026)
- **actbell**: event contract v1 types: `aggregate { type, id, seq }`, `trace_id`, nullable `project_id`, per-type event payloads (`task.escalated` escalation, `task.resolved` resolution_note, `call.completed` acknowledged), new `board.action_triggered` event, ping renamed to `webhook.ping` (as the server sends it). `WEBHOOK_EVENT_TYPES`, `EventOrder` (drop repeated / late events by `aggregate.seq`).
- **actbell**: `traceId` request option (sent as `x-request-id`, comes back as the events' `trace_id`). `QuotaExceededError` for 429 `quota_exceeded`; a used-up quota is no longer retried unless Retry-After is 60 s or less. `RateLimitError.retryAfter` no longer reads a missing header as 0.
- **actbell**: `AlertAccepted.queued` (async ingest answers 202 with `task_id: null`), `skipped`, `attachments`. API key scopes `templates:*` / `boards:*` in `API_KEY_SCOPES`.
- **actbell** `ActBellUser`: `stream()` (live changes over SSE, auto refresh on 401), `taskSummary()`, `myOpenWork()`, `attachFiles()`, `uploadFiles()`, `getIngestLink()`, `regenerateIngestLink()`, `removeProjectMember()`. `parseEventStream()` exported.
- **@actbell/mcp**: `my_open_work`, `task_summary` (read), `attach_file` (write), `remove_project_member` (admin); `create_webhook` accepts `board.action_triggered`; `send_alert` explains `queued`; `create_ingest_link` says the old link stops.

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
