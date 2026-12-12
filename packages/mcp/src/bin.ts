#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ActBell, ActBellUser, DEFAULT_BASE_URL } from 'actbell';
import { configFromEnv, createServer } from './server.js';
import { defaultSessionFile, loadSession, saveSession, withSessionLock } from './session-store.js';
import { createUserServer } from './user-server.js';
import { VERSION } from './version.js';

const env = process.env;
const arg = process.argv[2];
if (arg === '--version' || arg === '-v') {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}
if (arg === '--help' || arg === '-h') {
  process.stdout.write(`actbell-mcp ${VERSION} — MCP server (stdio) for ActBell

Two ways to connect:
  API key mode (default)   ACTBELL_API_KEY=tk_live_... or tk_test_...
                           For integrations and unattended agents. Limited to the key's scopes/projects.
  Sign in as me            ACTBELL_MCP_AUTH=user  (optional ACTBELL_USER_EMAIL=you@company.com)
                           The agent asks you to approve on your phone, then acts as you, with your role.
                           Sign it out any time from the app (signed-in devices).

Env:
  ACTBELL_PROJECT_ID              default project
  ACTBELL_BASE_URL                default ${DEFAULT_BASE_URL}
  ACTBELL_MCP_PERMISSIONS         read | write (default) | admin   (admin = settings: projects, members, invites,
                                  alert links, API keys, webhooks, escalation, on-call)
  ACTBELL_MCP_PROJECTS=a,b        only these projects
  ACTBELL_MCP_ALLOW_CRITICAL=1    allow priority "critical" (rings through Do Not Disturb)
  ACTBELL_MCP_SESSION_FILE        where sign-in tokens are kept (default ~/.config/actbell/mcp-session.json, mode 600)
`);
  process.exit(0);
}

let config;
try {
  config = configFromEnv(env);
} catch (e) {
  process.stderr.write(`actbell-mcp: ${(e as Error).message}\n`);
  process.exit(1);
}

let server;
if (env.ACTBELL_MCP_AUTH === 'user') {
  const baseUrl = env.ACTBELL_BASE_URL ?? DEFAULT_BASE_URL;
  const host = new URL(baseUrl).host;
  const file = defaultSessionFile(env);
  const tokens = await loadSession(file, host);
  const user = new ActBellUser({
    baseUrl,
    tokens,
    onTokens: (t) => saveSession(file, host, t),
    syncTokens: { lock: (fn) => withSessionLock(file, fn), load: () => loadSession(file, host) },
  });
  server = createUserServer(user, config, { email: env.ACTBELL_USER_EMAIL, deviceName: env.ACTBELL_MCP_DEVICE_NAME });
} else {
  if (!env.ACTBELL_API_KEY) {
    process.stderr.write('actbell-mcp: set ACTBELL_API_KEY (tk_live_... or tk_test_...), or ACTBELL_MCP_AUTH=user to sign in as yourself\n');
    process.exit(1);
  }
  server = createServer(new ActBell({ apiKey: env.ACTBELL_API_KEY }), config);
}
await server.connect(new StdioServerTransport());
process.stderr.write(`actbell-mcp ${VERSION} ready (stdio, ${env.ACTBELL_MCP_AUTH === 'user' ? 'user' : 'api key'} mode)\n`);
