# @actbell/mcp

[Model Context Protocol](https://modelcontextprotocol.io) server for [ActBell](https://actbell.com). Lets AI agents (Claude, Cursor, VS Code, any MCP client) send alerts, create and follow up tasks, and draft templates and Action Boards.

## Setup

Create an API key in ActBell (Admin → Developer → API keys). Give the agent its own key, limited to the projects and scopes it needs. Start with a `tk_test_` sandbox key.

**Claude Code**

```bash
claude mcp add actbell --env ACTBELL_API_KEY=tk_test_... --env ACTBELL_PROJECT_ID=prj_... -- npx -y @actbell/mcp
```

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
| `ACTBELL_API_KEY` | Required. `tk_live_...` or `tk_test_...` |
| `ACTBELL_PROJECT_ID` | Default project |
| `ACTBELL_BASE_URL` | Default `https://api.actbell.com/v1` |
| `ACTBELL_MCP_READ_ONLY=1` | Register read tools only |
| `ACTBELL_MCP_PROJECTS=prj_a,prj_b` | Agent may only touch these projects |
| `ACTBELL_MCP_ALLOW_CRITICAL=1` | Allow `critical` priority. Off by default because it rings phones through Do Not Disturb |

## Tools

Read: `whoami`, `list_projects`, `get_project`, `list_members`, `list_tasks`, `get_task`, `get_task_timeline`, `list_templates`*, `list_boards`*, `get_board`*

Write: `send_alert`, `resolve_alert`, `create_task`, `update_task`, `add_comment`, `create_template`*, `publish_template_version`*, `create_board`*

\* experimental: needs a server with the templates/boards API. The server validates every template and board and the tool returns the list of problems so the agent can fix them.

Every alert and task created through MCP is tagged `source.system = "mcp"` so people can see it came from an agent.

## Use from code

```ts
import { ActBell } from 'actbell';
import { createServer } from '@actbell/mcp';
const server = createServer(new ActBell({ apiKey }), { readOnly: true });
```

MIT
