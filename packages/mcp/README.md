# @actbell/mcp

[Model Context Protocol](https://modelcontextprotocol.io) server for [ActBell](https://actbell.com). Lets AI agents (Claude, Cursor, VS Code, any MCP client) send alerts, create and follow up tasks, and draft templates and Action Boards.

## Two ways to connect

| | API key mode (default) | Sign in as me (`ACTBELL_MCP_AUTH=user`) |
|---|---|---|
| For | integrations, unattended agents, CI | a person's own AI assistant or coding agent |
| Acts as | the API key (scopes + projects) | that person, with their role |
| Setup | create a key in Admin → Developer | approve on your phone (tap the 2-digit number) |
| Revoke | revoke the key | phone → signed-in devices, or `sign_out` |
| Covers | alerts, tasks, comments, projects, webhooks, templates/boards* | every menu the person can use: tasks, projects, members, invites, alert links, API keys, escalation, on-call, reports |

Permission level for both: `ACTBELL_MCP_PERMISSIONS=read | write | admin` (default `write`). `admin` adds settings tools.

## Setup

Create an API key in ActBell (Admin → Developer → API keys). Give the agent its own key, limited to the projects and scopes it needs. Start with a `tk_test_` sandbox key.

**Claude Code**

```bash
claude mcp add actbell --env ACTBELL_API_KEY=tk_test_... --env ACTBELL_PROJECT_ID=prj_... -- npx -y @actbell/mcp
```

Sign in as me (no key needed; you approve on your phone the first time):

```bash
claude mcp add actbell --env ACTBELL_MCP_AUTH=user --env ACTBELL_USER_EMAIL=you@company.com --env ACTBELL_MCP_PERMISSIONS=admin -- npx -y @actbell/mcp
```

Tokens are kept in `~/.config/actbell/mcp-session.json` (mode 600).

**Claude Desktop / Cursor / others** (`mcpServers` JSON):

```json
{
  "mcpServers": {
    "actbell": {
      "command": "npx",
      "args": ["-y", "@actbell/mcp"],
      "env": { "ACTBELL_API_KEY": "tk_test_...", "ACTBELL_PROJECT_ID": "prj_..." }
    }
  }
}
```

## Environment

| Variable | Meaning |
|---|---|
| `ACTBELL_API_KEY` | API key mode: `tk_live_...` or `tk_test_...` |
| `ACTBELL_MCP_AUTH=user` | Sign in as me mode |
| `ACTBELL_USER_EMAIL` | Email used by `sign_in` |
| `ACTBELL_MCP_PERMISSIONS` | `read`, `write` (default) or `admin` |
| `ACTBELL_MCP_SESSION_FILE` | Where sign-in tokens are stored |
| `ACTBELL_PROJECT_ID` | Default project |
| `ACTBELL_BASE_URL` | Default `https://api.actbell.com/v1` |
| `ACTBELL_MCP_PROJECTS=prj_a,prj_b` | Agent may only touch these projects |
| `ACTBELL_MCP_ALLOW_CRITICAL=1` | Allow `critical` priority. Off by default because it rings phones through Do Not Disturb |

## Tools

**API key mode**
- read: `whoami`, `list_projects`, `get_project`, `list_members`, `list_tasks`, `get_task` (with comments + timeline), `get_task_timeline`, + template/board read tools
- write: `send_alert`, `resolve_alert`, `create_task`, `update_task`, `add_comment`, + template/board build tools (key scopes `templates:write` / `boards:write`)
- admin: `list_webhooks`, `create_webhook`, `delete_webhook`, `test_webhook`

**Sign in as me**
- always: `sign_in`, `sign_in_status`, `sign_out`
- read: `whoami`, `list_projects`, `list_members`, `list_tasks` (default: my unfinished tasks), `get_task`, `my_notifications`, `my_open_work` (my open tasks across projects, most urgent first), `task_summary` (home screen numbers), `get_report` (dashboard numbers), `list_signed_in_sessions`
- read also: template/board read tools
- write: `create_task` (can start from a `template`), `update_task`, `acknowledge_task`, `press_task_button`, `add_comment`, `attach_file`, `send_test_alert`
- admin: `create_project`, `update_project`, `add_project_members`, `remove_project_member`, `update_member`, `invite_member`, `list_invites`, `revoke_invite`, `list_ingest_links`, `create_ingest_link`, `revoke_ingest_link`, `list_api_keys`, `create_api_key`, `revoke_api_key`, `list_escalation_policies`, `save_escalation_policy`, `set_project_default_policy`, `list_oncall_schedules`, `save_oncall_schedule`, `who_is_on_call`, `sign_out_session`, + template/board build tools (role manager and up)

**Departments, task types and boards (Flow v2)**
- read (both modes): `list_departments`, `list_templates` (project / department / `library: true`), `get_template`, `list_boards`, `get_board`, `get_board_data` (live counts, lists and machine values), `get_board_format` (board JSON v2 with example: AI reads this before writing a board)
- press (sign in as me, write): `press_board_button` (a create_task button creates the task on the server)
- build (both modes): `validate_board`, `create_board`, `update_board`, `delete_board`, `create_template` (with `department_id`, `fields`), `copy_template`, `update_template`, `delete_template`
- build (sign in as me only): `create_department`, `update_department`, `set_department_members`, `delete_department`, `create_default_board`
- `create_task` / `update_task` / `list_tasks` take `department_id`; `create_task` takes `template` and fills its fields

`create_board` / `update_board` always run the server's board validator first. If it would drop or change anything, nothing is saved and the AI gets the list of problems (path, reason, Thai summary) to fix, unless it passes `accept_changes: true`. Updates use the version it read (`If-Match`), so a parallel edit gives `version_conflict` instead of being overwritten. `update_template` takes only the fields to change.

Hosted server (mcp.actbell.com, OAuth): read tools need `actbell:read`; `press_board_button` needs `actbell:write`; build tools appear only with `actbell:admin` (the API requires it for template/board writes and for `/boards/validate`).

**Prompt** `work_on_task(task_id)`: for coding/ops agents. Read the task, set `in_progress`, comment progress, resolve with a note (or set `waiting` with a question).

Safety: `critical` priority is blocked unless `ACTBELL_MCP_ALLOW_CRITICAL=1`; `ACTBELL_MCP_PROJECTS` limits projects; destructive tools are annotated so MCP clients ask before running them; the server always enforces the person's role. Secrets (new API keys, alert links, webhook secrets) are returned once: tell the agent to put them in the target system, not in chat.

## Use from code

```ts
import { ActBell } from 'actbell';
import { createServer } from '@actbell/mcp';
const server = createServer(new ActBell({ apiKey }), { permissions: 'read' });
```

MIT
