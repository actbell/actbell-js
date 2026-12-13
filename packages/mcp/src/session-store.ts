import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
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
  // write a temp file and rename it over: readers never see a half-written file (R2-29)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

/**
 * Cross-process lock next to the session file (`<file>.lock` directory; mkdir is atomic). Several MCP servers on
 * one machine (Claude Desktop + Claude Code) share the sign-in, and only one may refresh at a time (R2-29).
 * A lock older than `staleMs` is taken over (its holder crashed).
 */
export async function withSessionLock<T>(file: string, fn: () => Promise<T>, opts: { waitMs?: number; staleMs?: number } = {}): Promise<T> {
  const lock = `${file}.lock`;
  const waitMs = opts.waitMs ?? 15_000, staleMs = opts.staleMs ?? 30_000;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const start = Date.now();
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > staleMs) { await rm(lock, { recursive: true, force: true }); continue; }
      if (Date.now() - start > waitMs) throw new Error(`actbell-mcp: session file is locked (${lock})`);
      await new Promise((r) => setTimeout(r, 50 + Math.random() * 50));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
