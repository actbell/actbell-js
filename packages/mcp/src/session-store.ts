import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { UserTokens } from 'actbell';

export type StoredSession = Pick<UserTokens, 'access_token' | 'refresh_token' | 'org_id' | 'session_id'>;

/** One file per machine user, one entry per API host. Mode 0600. */
export function defaultSessionFile(env: Record<string, string | undefined>): string {
  if (env.ACTBELL_MCP_SESSION_FILE) return env.ACTBELL_MCP_SESSION_FILE;
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'actbell', 'mcp-session.json');
}

export async function loadSession(file: string, host: string): Promise<StoredSession | undefined> {
  try {
    const all = JSON.parse(await readFile(file, 'utf8')) as Record<string, StoredSession>;
    return all[host];
  } catch {
    return undefined;
  }
}

export async function saveSession(file: string, host: string, s: StoredSession | undefined): Promise<void> {
  let all: Record<string, StoredSession> = {};
  try {
    all = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    /* new file */
  }
  if (s) all[host] = { access_token: s.access_token, refresh_token: s.refresh_token, org_id: s.org_id ?? null, session_id: s.session_id };
  else delete all[host];
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(all, null, 2), { mode: 0o600 });
  await chmod(file, 0o600);
}
