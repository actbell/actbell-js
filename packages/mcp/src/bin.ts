#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ActBell } from 'actbell';
import { configFromEnv, createServer } from './server.js';
import { VERSION } from './version.js';

const arg = process.argv[2];
if (arg === '--version' || arg === '-v') {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}
if (arg === '--help' || arg === '-h') {
  process.stdout.write(`actbell-mcp ${VERSION} — MCP server (stdio) for ActBell

Env:
  ACTBELL_API_KEY            required, tk_live_... or tk_test_... (use a key limited to the scopes/projects the agent needs)
  ACTBELL_PROJECT_ID         default project
  ACTBELL_BASE_URL           default https://api.actbell.com/v1
  ACTBELL_MCP_READ_ONLY=1    only read tools
  ACTBELL_MCP_PROJECTS=a,b   only these projects
  ACTBELL_MCP_ALLOW_CRITICAL=1  allow priority "critical" (rings through Do Not Disturb)
`);
  process.exit(0);
}
if (!process.env.ACTBELL_API_KEY) {
  process.stderr.write('actbell-mcp: set ACTBELL_API_KEY (tk_live_... or tk_test_...)\n');
  process.exit(1);
}

const server = createServer(new ActBell({ apiKey: process.env.ACTBELL_API_KEY }), configFromEnv(process.env));
await server.connect(new StdioServerTransport());
process.stderr.write(`actbell-mcp ${VERSION} ready (stdio)\n`);
