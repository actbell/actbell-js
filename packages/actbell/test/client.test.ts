import { describe, expect, it } from 'vitest';
import { ActBell, AuthenticationError, ConflictError, NotFoundError, RateLimitError, ValidationError, APIConnectionError, VERSION, DEFAULT_BASE_URL } from '../src/index.js';
import { mockFetch, TASK } from './helpers.js';
import pkg from '../package.json' with { type: 'json' };

const make = (f: ReturnType<typeof mockFetch>, extra = {}) =>
  new ActBell({ apiKey: 'tk_test_abc', projectId: 'prj_a', fetch: f, ...extra });

describe('client basics', () => {
  it('VERSION matches package.json', () => expect(VERSION).toBe(pkg.version));

  it('defaults to api.actbell.com and sends auth + user agent', async () => {
    const f = mockFetch({ body: { key_id: 'key_1', name: 'n', mode: 'test', org: { id: 'org_1', name: 'O' }, project_ids: [], scopes: [], rate_limit: { per_minute: 60, burst: 60 }, api_version: '2026-12-01' } });
    const me = await make(f).me();
    expect(me.mode).toBe('test');
    expect(f.calls[0]!.url).toBe(`${DEFAULT_BASE_URL}/me`);
    expect(f.calls[0]!.headers.authorization).toBe('Bearer tk_test_abc');
    expect(f.calls[0]!.headers['user-agent']).toMatch(/^actbell-js\/0\.1\.0/);
    expect(f.calls[0]!.headers['idempotency-key']).toBeUndefined();
  });

  it('honours baseUrl and Api-Version', async () => {
    const f = mockFetch({ body: { data: [], has_more: false, next_cursor: null } });
    await make(f, { baseUrl: 'http://localhost:3000/v1/', apiVersion: '2026-12-01' }).projects.list();
    expect(f.calls[0]!.url).toBe('http://localhost:3000/v1/projects');
    expect(f.calls[0]!.headers['api-version']).toBe('2026-12-01');
  });

  it('fails fast without an API key', async () => {
    const old = process.env.ACTBELL_API_KEY;
    delete process.env.ACTBELL_API_KEY;
    const f = mockFetch({ body: {} });
    await expect(new ActBell({ fetch: f }).me()).rejects.toBeInstanceOf(APIConnectionError);
    expect(f.calls).toHaveLength(0);
    if (old) process.env.ACTBELL_API_KEY = old;
  });

  it('refuses to run in a browser unless allowed', () => {
    (globalThis as any).window = { document: {} };
    try {
      expect(() => new ActBell({ apiKey: 'k' })).toThrow(/browser/);
      expect(() => new ActBell({ apiKey: 'k', dangerouslyAllowBrowser: true })).not.toThrow();
    } finally {
      delete (globalThis as any).window;
    }
  });
});

describe('tasks', () => {
  it('create uses default project and an idempotency key', async () => {
    const f = mockFetch({ status: 201, body: TASK });
    const t = await make(f).tasks.create({ title: 'Pump', priority: 'high', assignees: [{ external_id: 'EMP-1' }] });
    expect(t.id).toBe(TASK.id);
    const c = f.calls[0]!;
    expect(c.method).toBe('POST');
    expect(c.body).toEqual({ title: 'Pump', priority: 'high', assignees: [{ external_id: 'EMP-1' }], project_id: 'prj_a' });
    expect(c.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(c.headers['content-type']).toBe('application/json');
  });

  it('create without any project throws TypeError', () => {
    const f = mockFetch({ body: TASK });
    expect(() => new ActBell({ apiKey: 'k', fetch: f }).tasks.create({ title: 'x' })).toThrow(TypeError);
  });

  it('update sends PATCH + If-Match; resolve sets note', async () => {
    const f = mockFetch({ body: { ...TASK, status: 'resolved' } });
    const c = make(f);
    await c.tasks.update('tsk_1', { priority: 'low' }, { ifMatch: 'W/"1"', idempotencyKey: 'my-key' });
    await c.tasks.resolve('tsk_1', 'fixed');
    expect(f.calls[0]!.headers['content-type']).toBe('application/json');
    expect(f.calls[0]!.headers['if-match']).toBe('W/"1"');
    expect(f.calls[0]!.headers['idempotency-key']).toBe('my-key');
    expect(f.calls[1]!.body).toEqual({ status: 'resolved', resolution_note: 'fixed' });
  });

  it('list encodes arrays and dates; iterate follows cursors', async () => {
    const f = mockFetch(
      { body: { data: [TASK], has_more: true, next_cursor: 'c2' } },
      { body: { data: [{ ...TASK, id: 'tsk_2' }], has_more: false, next_cursor: null } },
    );
    const ids: string[] = [];
    for await (const t of make(f).tasks.iterate({ status: ['open', 'acknowledged'], updated_since: new Date('2026-12-01T00:00:00Z') })) ids.push(t.id);
    expect(ids).toEqual([TASK.id, 'tsk_2']);
    const u1 = new URL(f.calls[0]!.url);
    expect(u1.searchParams.get('status')).toBe('open,acknowledged');
    expect(u1.searchParams.get('updated_since')).toBe('2026-12-01T00:00:00.000Z');
    expect(new URL(f.calls[1]!.url).searchParams.get('cursor')).toBe('c2');
  });

  it('cancel returns void on 204 and encodes ids', async () => {
    const f = mockFetch({ status: 204 });
    await expect(make(f).tasks.cancel('tsk/../x')).resolves.toBeUndefined();
    expect(f.calls[0]!.url).toContain('/tasks/tsk%2F..%2Fx');
    expect(f.calls[0]!.method).toBe('DELETE');
  });

  it('comments and timeline', async () => {
    const f = mockFetch({ status: 201, body: { id: 'cmt_1', text: 'hi' } }, { body: { data: [] } });
    const c = make(f);
    await c.tasks.addComment('tsk_1', 'hi');
    await c.tasks.timeline('tsk_1');
    expect(f.calls[0]!.body).toEqual({ text: 'hi' });
    expect(f.calls[1]!.url).toMatch(/\/tasks\/tsk_1\/timeline$/);
  });
});

describe('alerts', () => {
  it('trigger fills event_action, project and a dedup key', async () => {
    const f = mockFetch({ status: 202, body: { status: 'accepted', event_id: 'evt_1', dedup_key: 'x', task_id: null, deduplicated: false } });
    await make(f).alerts.trigger({ title: 'Overheat', priority: 'critical' });
    const b = f.calls[0]!.body as any;
    expect(b.event_action).toBe('trigger');
    expect(b.project_id).toBe('prj_a');
    expect(b.dedup_key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('send(string) and resolve', async () => {
    const f = mockFetch({ status: 202, body: { status: 'accepted' } });
    const c = make(f);
    await c.send('Line 2 stopped');
    await c.alerts.resolve({ dedup_key: 'line2', note: 'ok' });
    expect((f.calls[0]!.body as any).title).toBe('Line 2 stopped');
    expect(f.calls[1]!.body).toEqual({ dedup_key: 'line2', note: 'ok', event_action: 'resolve', project_id: 'prj_a' });
  });
});

describe('errors and retries', () => {
  const sleepless = { maxRetries: 2 };

  it('maps problem+json to typed errors', async () => {
    const f = mockFetch({ status: 422, body: { title: 'Invalid', status: 422, code: 'validation_error', request_id: 'req_1', errors: [{ pointer: '/title', message: 'required' }] } });
    const err = await make(f).tasks.create({ title: '' }).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.code).toBe('validation_error');
    expect(err.requestId).toBe('req_1');
    expect(err.errors[0].pointer).toBe('/title');
  });

  it.each([
    [401, AuthenticationError],
    [404, NotFoundError],
    [409, ConflictError],
  ])('%i is not retried', async (status, cls) => {
    const f = mockFetch({ status, body: { title: 'x' } });
    await expect(make(f, sleepless).tasks.get('tsk_1')).rejects.toBeInstanceOf(cls);
    expect(f.calls).toHaveLength(1);
  });

  it('retries 429 with Retry-After, keeping the same idempotency key', async () => {
    const f = mockFetch({ status: 429, body: { title: 'slow down' }, headers: { 'retry-after': '0' } }, { status: 503, body: {} }, { status: 201, body: TASK });
    const c = new ActBell({ apiKey: 'k', projectId: 'p', fetch: f, maxRetries: 2 });
    (c as any).http.opts.sleep = async () => {};
    await c.tasks.create({ title: 'x' });
    expect(f.calls).toHaveLength(3);
    expect(new Set(f.calls.map((x) => x.headers['idempotency-key'])).size).toBe(1);
  });

  it('gives up after maxRetries with RateLimitError.retryAfter', async () => {
    const f = mockFetch({ status: 429, body: { title: 'slow' }, headers: { 'retry-after': '7' } });
    const c = new ActBell({ apiKey: 'k', fetch: f, maxRetries: 1 });
    (c as any).http.opts.sleep = async () => {};
    const err = await c.me().catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.retryAfter).toBe(7);
    expect(f.calls).toHaveLength(2);
  });

  it('network errors become APIConnectionError after retries', async () => {
    const f = mockFetch(new TypeError('fetch failed'));
    const c = new ActBell({ apiKey: 'k', fetch: f, maxRetries: 1 });
    (c as any).http.opts.sleep = async () => {};
    await expect(c.me()).rejects.toBeInstanceOf(APIConnectionError);
    expect(f.calls).toHaveLength(2);
  });

  it('plain JSON errors keep their message', async () => {
    const f = mockFetch({ status: 404, body: { message: 'Route GET:/v1/boards not found', error: 'Not Found', statusCode: 404 } });
    const err = await make(f).boards.list().catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.message).toBe('404: Route GET:/v1/boards not found');
  });

  it('non-JSON error bodies still produce an APIError', async () => {
    const f = async () => new Response('<html>bad gateway</html>', { status: 502, statusText: 'Bad Gateway' });
    const c = new ActBell({ apiKey: 'k', fetch: f, maxRetries: 0 });
    const err = await c.me().catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.message).toContain('bad gateway');
  });
});

describe('webhook endpoints + experimental', () => {
  it('CRUD paths', async () => {
    const f = mockFetch({ body: {} });
    const c = make(f);
    await c.webhooks.create({ url: 'https://x.example/h', events: ['task.resolved'] });
    await c.webhooks.rotateSecret('wh_1');
    await c.webhooks.listDeliveries('wh_1', { status: 'failed' });
    await c.webhooks.redeliver('wh_1', 'dlv_1');
    await c.templates.create({ key: 'machine_down', name: 'Machine down', title: 'Machine {{fields.machine}} down' });
    await c.templates.update('machine_down', { name: 'Machine down', title: 'x' }, { ifMatch: 3 });
    await c.templates.delete('machine_down');
    await c.boards.list({ project_id: 'prj_a' });
    await c.boards.create({ doc: { name: 'Line 3', widgets: [] } });
    await c.boards.update('brd_1', { doc: { name: 'Line 3' } }, { ifMatch: 2 });
    await c.boards.validate({ name: 'x' });
    await c.boards.delete('brd_1');
    await c.boards.data('brd_1');
    await c.boards.pushData('brd_1', { line3: { temp: 72 } });
    await c.templates.list({ library: true });
    await c.templates.copy('machine_down', { project_id: 'prj_a', department_id: 'dep_1' });
    await c.departments.list('prj_a');
    expect(f.calls.map((x) => `${x.method} ${new URL(x.url).pathname}${new URL(x.url).search}`)).toEqual([
      'POST /v1/webhooks',
      'POST /v1/webhooks/wh_1/rotate-secret',
      'GET /v1/webhooks/wh_1/deliveries?status=failed',
      'POST /v1/webhooks/wh_1/deliveries/dlv_1/redeliver',
      'POST /v1/templates',
      'PUT /v1/templates/machine_down',
      'DELETE /v1/templates/machine_down',
      'GET /v1/boards?project_id=prj_a',
      'POST /v1/boards',
      'PUT /v1/boards/brd_1',
      'POST /v1/boards/validate',
      'DELETE /v1/boards/brd_1',
      'GET /v1/boards/brd_1/data',
      'POST /v1/boards/brd_1/data',
      'GET /v1/templates?library=1',
      'POST /v1/templates/machine_down/copy',
      'GET /v1/projects/prj_a/departments',
    ]);
    const put = f.calls.find((x) => x.method === 'PUT')!;
    expect(put.headers['if-match']).toBe('"3"');
  });
});
