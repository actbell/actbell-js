import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

// Runs against the built package (npm run build first; CI does).
describe.runIf(existsSync(bin))('stdio binary', () => {
  it('starts and lists tools over stdio', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin],
      env: { ACTBELL_API_KEY: 'tk_test_x', ACTBELL_BASE_URL: 'http://127.0.0.1:9/v1', ACTBELL_MCP_READ_ONLY: '1', PATH: process.env.PATH ?? '' },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'stdio-test', version: '0' });
    await client.connect(transport);
    expect(client.getServerVersion()?.name).toBe('actbell');
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('whoami');
    expect(names).not.toContain('send_alert');
    const r: any = await client.callTool({ name: 'whoami', arguments: {} });
    expect(r.isError).toBe(true); // nothing listens on port 9
    expect(r.content[0].text).toMatch(/Could not reach/);
    await client.close();
  }, 30_000);
});
