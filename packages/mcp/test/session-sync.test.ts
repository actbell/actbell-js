// R2-29: two MCP processes sharing one session file must not both use the same refresh token.
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActBellUser } from 'actbell';
import { describe, expect, it } from 'vitest';
import { loadSession, saveSession, withSessionLock } from '../src/index.js';

function backend() {
  let gen = 0;
  let current = { access: 'at_0', refresh: 'rt_0' };
  let revoked = false;
  const calls: string[] = [];
  const f = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/auth/v1/refresh') {
      calls.push('refresh');
      const rt = JSON.parse(String(init.body)).refresh_token;
      await new Promise((r) => setTimeout(r, 30));
      if (revoked || rt !== current.refresh) { revoked = true; return json(401, { title: 'x', code: 'refresh_token_reused' }); }
      gen++;
      current = { access: `at_${gen}`, refresh: `rt_${gen}` };
      return json(200, { access_token: current.access, refresh_token: current.refresh, org_id: 'org_1', session_id: 'ses_1', user: {}, orgs: [] });
    }
    const auth = (init.headers as Record<string, string>).authorization;
    if (revoked || auth !== `Bearer ${current.access}`) return json(401, { title: 'x', code: 'invalid_token' });
    return json(200, { user: {}, orgs: [], org_id: 'org_1' });
  };
  current.access = 'at_live';
  return { f, calls, get revoked() { return revoked; } };
}

describe('R2-29 shared session file', () => {
  it('two processes refreshing at once: one refresh, nobody signed out', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'abmcp-sync-'));
    const file = join(dir, 's.json');
    const host = 'api.test';
    await saveSession(file, host, { access_token: 'at_old', refresh_token: 'rt_0', org_id: 'org_1', session_id: 'ses_1' });
    const b = backend();
    const make = async () => new ActBellUser({
      baseUrl: 'https://api.test', fetch: b.f as any, maxRetries: 0,
      tokens: await loadSession(file, host),
      onTokens: (t) => saveSession(file, host, t),
      syncTokens: { lock: (fn) => withSessionLock(file, fn), load: () => loadSession(file, host) },
    });
    const [p1, p2] = [await make(), await make()];
    await Promise.all([p1.me(), p2.me()]);
    expect(b.calls.filter((c) => c === 'refresh')).toHaveLength(1);
    expect(b.revoked).toBe(false);
    expect((await loadSession(file, host))?.refresh_token).toBe('rt_1');
    expect((await readdir(dir)).sort()).toEqual(['s.json']); // no temp or lock left behind
  });
});
