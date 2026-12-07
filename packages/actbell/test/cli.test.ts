import { describe, expect, it } from 'vitest';
import { run, type CliIO } from '../src/cli.js';
import { mockFetch, TASK } from './helpers.js';

const TOKEN = 'ing_' + 'b'.repeat(24);
const accepted = { status: 202, body: { status: 'accepted', event_id: 'evt_9', dedup_key: 'k', task_id: 'tsk_9', deduplicated: false } };

function io(env: Record<string, string> = {}, fetchImpl?: any, stdin = '') {
  const out: string[] = [];
  const err: string[] = [];
  const x: CliIO = { stdout: (s) => out.push(s), stderr: (s) => err.push(s), env, readStdin: async () => stdin, fetch: fetchImpl };
  return { x, out, err };
}

describe('cli', () => {
  it('--version and --help', async () => {
    const a = io();
    expect(await run(['--version'], a.x)).toBe(0);
    expect(a.out.join('')).toBe('0.1.0\n');
    const b = io();
    expect(await run(['--help'], b.x)).toBe(0);
    expect(b.out.join('')).toContain('actbell send');
  });

  it('send via ingest URL from env', async () => {
    const f = mockFetch(accepted);
    const a = io({ ACTBELL_INGEST_URL: `https://api.actbell.com/v1/ingest/${TOKEN}` }, f);
    expect(await run(['send', 'Backup', 'finished', '-p', 'high', '--tag', 'ops,backup'], a.x)).toBe(0);
    expect(f.calls[0]!.url).toBe(`https://api.actbell.com/v1/ingest/${TOKEN}`);
    expect(f.calls[0]!.body).toEqual({ title: 'Backup finished', priority: 'high', tags: 'ops,backup' });
    expect(a.out.join('')).toContain('tsk_9');
  });

  it('send reads stdin with "-" and uses --title', async () => {
    const f = mockFetch(accepted);
    const a = io({ ACTBELL_INGEST_TOKEN: TOKEN }, f, 'disk 91%\n');
    expect(await run(['send', '-', '--title', 'Disk report', '--json'], a.x)).toBe(0);
    expect(f.calls[0]!.body).toEqual({ title: 'Disk report', message: 'disk 91%' });
    expect(JSON.parse(a.out.join('')).task_id).toBe('tsk_9');
  });

  it('send via API key uses /alerts', async () => {
    const f = mockFetch(accepted);
    const a = io({ ACTBELL_API_KEY: 'tk_test_x', ACTBELL_PROJECT_ID: 'prj_a' }, f);
    expect(await run(['send', 'P-07 overheat', '-p', 'critical', '-k', 'line2/p07'], a.x)).toBe(0);
    expect(f.calls[0]!.url).toBe('https://api.actbell.com/v1/alerts');
    expect(f.calls[0]!.body).toMatchObject({ project_id: 'prj_a', event_action: 'trigger', title: 'P-07 overheat', priority: 'critical', dedup_key: 'line2/p07' });
  });

  it('usage errors exit 2', async () => {
    const a = io();
    expect(await run(['send', 'x'], a.x)).toBe(2);
    expect(a.err.join('')).toContain('No credentials');
    const b = io({ ACTBELL_INGEST_TOKEN: TOKEN });
    expect(await run(['send', 'x', '-p', 'urgent'], b.x)).toBe(2);
    const c = io();
    expect(await run(['nope'], c.x)).toBe(2);
    const d = io();
    expect(await run(['send', '--bogus'], d.x)).toBe(2);
  });

  it('API errors exit 1 with details', async () => {
    const f = mockFetch({ status: 401, body: { title: 'Unauthorized', code: 'invalid_ingest_token', detail: 'token ไม่ถูกต้อง' } });
    const a = io({ ACTBELL_INGEST_TOKEN: TOKEN }, f);
    expect(await run(['send', 'x'], a.x)).toBe(1);
    expect(a.err.join('')).toContain('invalid_ingest_token');
  });

  it('resolve and task commands', async () => {
    const f = mockFetch(accepted, { status: 201, body: TASK }, { body: { data: [TASK], has_more: false, next_cursor: null } });
    const env = { ACTBELL_API_KEY: 'tk_test_x', ACTBELL_PROJECT_ID: 'prj_a' };
    expect(await run(['resolve', 'line2/p07', '--note', 'ok'], io(env, f).x)).toBe(0);
    expect(f.calls[0]!.body).toMatchObject({ event_action: 'resolve', dedup_key: 'line2/p07', note: 'ok' });
    const a = io(env, f);
    expect(await run(['task', 'create', '--title', 'Pump', '--assignee', 'a@b.co'], a.x)).toBe(0);
    expect(f.calls[1]!.body).toMatchObject({ title: 'Pump', assignees: [{ email: 'a@b.co' }], project_id: 'prj_a' });
    expect(a.out.join('')).toContain('#7');
    expect(await run(['task', 'list'], io(env, f).x)).toBe(0);
    expect(new URL(f.calls[2]!.url).searchParams.get('status')).toBe('open,acknowledged,in_progress,waiting');
  });
});
