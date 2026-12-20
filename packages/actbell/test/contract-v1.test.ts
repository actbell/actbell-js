import { describe, expect, it } from 'vitest';
import {
  ActBell, ActBellUser, API_KEY_SCOPES, EventOrder, QuotaExceededError, RateLimitError, WEBHOOK_EVENT_TYPES,
  parseEventStream, signWebhook, verifyWebhook, type WebhookEvent,
} from '../src/index.js';
import { mockFetch } from './helpers.js';

const fast = (c: ActBell) => { (c as any).http.opts.sleep = async () => {}; return c; };

describe('event contract v1 (backend S-14..S-17)', () => {
  it('webhook event types match the backend list (incl. board.action_triggered, no ping)', () => {
    expect([...WEBHOOK_EVENT_TYPES].sort()).toEqual([
      'board.action_triggered', 'call.completed', 'comment.created', 'task.acknowledged', 'task.action_triggered',
      'task.created', 'task.escalated', 'task.resolved', 'task.updated',
    ]);
  });

  it('verifyWebhook returns aggregate and trace_id, and narrows by type', async () => {
    const body = JSON.stringify({
      id: 'msg_1', type: 'task.escalated', api_version: '2026-12-01', created_at: '2026-12-20T00:00:00Z', org_id: 'org_1', project_id: 'prj_a',
      aggregate: { type: 'task', id: 'tsk_1', seq: 4 }, trace_id: 'req-abc',
      data: { task: { id: 'tsk_1', object: 'task', project_id: 'prj_a', number: 1, title: 'x', status: 'open', priority: 'high', assignees: [], etag: 'W/"4"', created_at: 'a', updated_at: 'b' },
        escalation: { step: 1, loop: 0, channels: ['push'], users: ['usr_1'], policy: null } },
    });
    const ts = 1_800_000_000;
    const sig = await signWebhook('whsec_dGVzdA==', 'msg_1', ts, body);
    const ev = await verifyWebhook<WebhookEvent>(body, { 'webhook-id': 'msg_1', 'webhook-timestamp': String(ts), 'webhook-signature': sig }, 'whsec_dGVzdA==', { now: ts });
    expect(ev.aggregate).toEqual({ type: 'task', id: 'tsk_1', seq: 4 });
    expect(ev.trace_id).toBe('req-abc');
    if (ev.type === 'task.escalated') expect(ev.data.escalation.step).toBe(1);
    else throw new Error('wrong type');
  });

  it('EventOrder drops duplicates and older seqs per aggregate', () => {
    const o = new EventOrder(3);
    const t = (id: string, seq: number | null, agg = 'tsk_1') => ({ id, aggregate: { type: 'task' as const, id: agg, seq } });
    expect(o.accept(t('m1', 2))).toBe(true);
    expect(o.accept(t('m1', 2))).toBe(false); // duplicate id
    expect(o.accept(t('m2', 1))).toBe(false); // late
    expect(o.accept(t('m3', 2))).toBe(true); // same version, other event (e.g. comment + update)
    expect(o.accept(t('m4', 1, 'tsk_2'))).toBe(true); // other task
    expect(o.accept(t('m5', null))).toBe(true); // no seq: de-dup only
    expect(o.accept({ id: 'm6' })).toBe(true); // old event without aggregate
    expect(o.seqOf('task', 'tsk_1')).toBe(2);
    expect(o.accept(t('m1', 9))).toBe(true); // m1 fell out of the 3-id window
  });
});

describe('quota and trace id', () => {
  it('does not retry a used-up quota without a short Retry-After', async () => {
    const f = mockFetch({ status: 429, body: { title: 'Too Many Requests', code: 'quota_exceeded', quota: 'storage_bytes', limit: 5, used: 5 } });
    const c = fast(new ActBell({ apiKey: 'tk_test_x', projectId: 'prj_a', fetch: f, maxRetries: 3 }));
    const err = await c.alerts.trigger({ title: 't', dedup_key: 'k' }).catch((e) => e);
    expect(err).toBeInstanceOf(QuotaExceededError);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.quota).toEqual({ quota: 'storage_bytes', limit: 5, used: 5 });
    expect(err.retryAfter).toBeUndefined();
    expect(f.calls).toHaveLength(1);
  });

  it('still retries an ordinary 429 and a quota window with a short Retry-After', async () => {
    const f = mockFetch(
      { status: 429, body: { code: 'rate_limited' } },
      { status: 429, body: { code: 'quota_exceeded' }, headers: { 'retry-after': '3' } },
      { status: 202, body: { status: 'accepted', event_id: 'alr_1', dedup_key: 'k', task_id: null, deduplicated: false, queued: true } },
    );
    const c = fast(new ActBell({ apiKey: 'tk_test_x', projectId: 'prj_a', fetch: f, maxRetries: 3 }));
    const r = await c.alerts.trigger({ title: 't', dedup_key: 'k' });
    expect(r.queued).toBe(true);
    expect(r.task_id).toBeNull();
    expect(f.calls).toHaveLength(3);
  });

  it('sends traceId as x-request-id and rejects bad ones', async () => {
    const f = mockFetch({ body: { key_id: 'k' } });
    const c = new ActBell({ apiKey: 'tk_test_x', fetch: f });
    await c.me({ traceId: 'job-42:step.1' });
    expect(f.calls[0]!.headers['x-request-id']).toBe('job-42:step.1');
    await expect(c.me({ traceId: 'has space' })).rejects.toBeInstanceOf(TypeError);
  });

  it('API key scopes include templates and boards', () => {
    expect(API_KEY_SCOPES).toEqual(expect.arrayContaining(['templates:read', 'templates:write', 'boards:read', 'boards:write']));
  });
});

const user = (f: ReturnType<typeof mockFetch> | ((u: string, i: RequestInit) => Promise<Response>)) =>
  new ActBellUser({ baseUrl: 'http://api.test/v1', fetch: f as never, tokens: { access_token: 'at', refresh_token: 'rt' }, maxRetries: 0 });

describe('new /app/v1 endpoints', () => {
  it('summary, open work, member removal, ingest link', async () => {
    const f = mockFetch(
      { body: { me: { open: 2 }, first: null } },
      { body: { generated_at: 'x', total: 1, more: false, needs_ack: 1, data: [] } },
      { status: 204 },
      { body: { link: null } },
      { status: 201, body: { link: { id: 'ing_1', url: 'http://api.test/v1/ingest/ing_x' } } },
    );
    const u = user(f);
    expect((await u.taskSummary({ project_id: 'prj_a' })).me.open).toBe(2);
    expect((await u.myOpenWork()).needs_ack).toBe(1);
    await u.removeProjectMember('prj_a', 'usr_2');
    expect(await u.getIngestLink('prj_a')).toBeNull();
    expect((await u.regenerateIngestLink('prj_a')).id).toBe('ing_1');
    expect(f.calls.map((c) => `${c.method} ${c.url.replace('http://api.test', '')}`)).toEqual([
      'GET /app/v1/tasks/summary?project_id=prj_a',
      'GET /app/v1/widget/tasks',
      'DELETE /app/v1/projects/prj_a/members/usr_2',
      'GET /app/v1/projects/prj_a/ingest-link',
      'POST /app/v1/projects/prj_a/ingest-link/regenerate',
    ]);
  });

  it('attachFiles / uploadFiles send multipart with every file', async () => {
    const f = mockFetch({ status: 201, body: { data: [{ id: 'att_1' }] } });
    const u = user(f);
    await u.attachFiles('tsk_1', [{ data: new Uint8Array([1, 2, 3]), filename: 'a.jpg', contentType: 'image/jpeg' }, { data: new Blob(['hi'], { type: 'text/plain' }), filename: 'b.txt' }]);
    await u.uploadFiles([{ data: new ArrayBuffer(4), filename: 'c.bin' }]);
    const form = f.calls[0]!.rawBody as FormData;
    expect(f.calls[0]!.url).toBe('http://api.test/app/v1/tasks/tsk_1/attachments');
    expect(f.calls[0]!.headers['content-type']).toBeUndefined(); // fetch sets the multipart boundary
    const files = form.getAll('file') as File[];
    expect(files.map((x) => [x.name, x.type, x.size])).toEqual([['a.jpg', 'image/jpeg', 3], ['b.txt', 'text/plain', 2]]);
    expect(f.calls[1]!.url).toBe('http://api.test/app/v1/uploads');
    expect(((f.calls[1]!.rawBody as FormData).get('file') as File).type).toBe('application/octet-stream');
    await expect(u.uploadFiles([])).rejects.toBeInstanceOf(TypeError);
  });
});

function sse(chunks: string[], status = 200) {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close(); } }), { status, headers: { 'content-type': 'text/event-stream' } });
}

describe('live stream (/app/v1/stream)', () => {
  it('parses frames split across chunks, skips pings, CRLF ok', async () => {
    const out = [];
    for await (const f of parseEventStream(sse([': ok\n\n', 'event: change\r\nid: msg_1\r\nda', 'ta: {"a":1}\r\n\r\n: ping\n\n', 'data: x\ndata: y\n\n']).body!)) out.push(f);
    expect(out).toEqual([{ event: 'change', id: 'msg_1', data: '{"a":1}' }, { event: 'message', id: undefined, data: 'x\ny' }]);
  });

  it('yields changes, refreshes once on 401', async () => {
    const calls: { url: string; auth: string }[] = [];
    const f = async (url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>).authorization ?? '';
      calls.push({ url, auth });
      if (url.endsWith('/auth/v1/refresh')) return new Response(JSON.stringify({ access_token: 'at2', refresh_token: 'rt2', org_id: 'org_1' }), { status: 200 });
      if (auth === 'Bearer at') return new Response(JSON.stringify({ title: 'Unauthorized' }), { status: 401 });
      return sse([': ok\n\n', 'event: change\nid: msg_9\ndata: {"type":"task.updated","aggregate":{"type":"task","id":"tsk_1","seq":7},"seq":7}\n\n']);
    };
    const got = [];
    for await (const c of user(f).stream()) got.push(c);
    expect(got).toEqual([{ id: 'msg_9', type: 'task.updated', aggregate: { type: 'task', id: 'tsk_1', seq: 7 }, seq: 7 }]);
    expect(calls.map((c) => c.url.replace('http://api.test', ''))).toEqual(['/app/v1/stream', '/auth/v1/refresh', '/app/v1/stream']);
    expect(calls[2]!.auth).toBe('Bearer at2');
  });

  it('ends quietly when aborted and throws APIError on 403', async () => {
    const ac = new AbortController();
    const f = async (_u: string, init: RequestInit) => {
      if (ac.signal.aborted) throw new DOMException('aborted', 'AbortError');
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(': ok\n\n')); init.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError'))); } }), { status: 200 });
    };
    const it = user(f).stream({ signal: ac.signal });
    const next = it.next();
    setTimeout(() => ac.abort(), 10);
    expect(await next).toEqual({ value: undefined, done: true });
    const deny = async () => new Response(JSON.stringify({ title: 'Forbidden', code: 'no_org' }), { status: 403 });
    await expect(user(deny).stream().next()).rejects.toMatchObject({ status: 403, code: 'no_org' });
  });
});
