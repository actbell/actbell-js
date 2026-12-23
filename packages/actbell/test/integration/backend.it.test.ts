/**
 * Runs the SDK against a real ActBell backend (services/backend in the private repo).
 * Skipped unless ACTBELL_IT_BASE_URL and ACTBELL_IT_API_KEY are set, for example:
 *   ACTBELL_IT_BASE_URL=http://localhost:3000/v1 ACTBELL_IT_API_KEY=tk_live_... \
 *   ACTBELL_IT_PROJECT_ID=prj_... ACTBELL_IT_INGEST_TOKEN=ing_... npx vitest run test/integration
 * The backend must allow http webhooks (WEBHOOK_ALLOW_INSECURE=true) and run its worker.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ActBell, EventOrder, NotFoundError, ValidationError, verifyWebhook, type WebhookEvent } from '../../src/index.js';

const BASE = process.env.ACTBELL_IT_BASE_URL;
const KEY = process.env.ACTBELL_IT_API_KEY;
const PROJECT = process.env.ACTBELL_IT_PROJECT_ID;
const INGEST = process.env.ACTBELL_IT_INGEST_TOKEN;

describe.runIf(BASE && KEY && PROJECT)('real backend', () => {
  const ab = new ActBell({ apiKey: KEY, baseUrl: BASE, projectId: PROJECT });
  const run = `it-${Date.now()}`;
  let receiver: Server;
  let receiverUrl = '';
  const received: { raw: string; headers: Record<string, string | string[] | undefined> }[] = [];

  beforeAll(async () => {
    receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push({ raw: Buffer.concat(chunks).toString('utf8'), headers: req.headers });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
  });
  afterAll(() => receiver?.close());

  it('me + projects', async () => {
    const me = await ab.me();
    expect(me.scopes).toContain('tasks:write');
    const projects = await ab.projects.list();
    expect(projects.data.map((p) => p.id)).toContain(PROJECT);
    const members = await ab.projects.listMembers(PROJECT!);
    expect(members.data.length).toBeGreaterThan(0);
  });

  it('task lifecycle with etag, comments, timeline and webhook signatures', async () => {
    const wh = await ab.webhooks.create({ url: receiverUrl, events: ['task.created', 'task.resolved', 'comment.created'], description: run });
    expect(wh.secret).toMatch(/^whsec_/);
    try {
      const t = await ab.tasks.create({ title: `SDK ${run}`, priority: 'low', tags: ['sdk-it'], source: { system: 'sdk-it', ref: run }, metadata: { run } }, { traceId: `sdk-${run}` });
      expect(t.id).toMatch(/^tsk_/);
      const got = await ab.tasks.get(t.id);
      expect(got.title).toBe(`SDK ${run}`);

      const found = await ab.tasks.list({ source_ref: run });
      expect(found.data.map((x) => x.id)).toContain(t.id);

      const up = await ab.tasks.update(t.id, { priority: 'normal' }, { ifMatch: got.etag });
      expect(up.priority).toBe('normal');
      await expect(ab.tasks.update(t.id, { priority: 'high' }, { ifMatch: got.etag, maxRetries: 0 })).rejects.toMatchObject({ status: 412 });

      const c = await ab.tasks.addComment(t.id, 'สวัสดีจาก SDK');
      expect(c.text).toBe('สวัสดีจาก SDK');
      expect((await ab.tasks.listComments(t.id)).data.length).toBeGreaterThan(0);

      const done = await ab.tasks.resolve(t.id, 'done by SDK test');
      expect(done.status).toBe('resolved');
      const tl = await ab.tasks.timeline(t.id);
      expect(tl.data.map((e) => e.kind)).toEqual(expect.arrayContaining(['created', 'resolved']));

      // wait for the worker to deliver webhooks, then verify every signature
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !received.some((r) => r.raw.includes('task.resolved'))) await new Promise((r) => setTimeout(r, 300));
      const events: WebhookEvent[] = [];
      for (const r of received) events.push(await verifyWebhook(r.raw, r.headers, wh.secret));
      const types = events.filter((e) => (e.data as any).task?.id === t.id || (e.data as any).task_id === t.id).map((e) => e.type);
      expect(types).toEqual(expect.arrayContaining(['task.created', 'comment.created', 'task.resolved']));
      // event contract v1: aggregate + trace_id; created carries the trace id we sent
      const created = events.find((e) => e.type === 'task.created' && (e.data as any).task.id === t.id)!;
      expect(created.trace_id).toBe(`sdk-${run}`);
      expect(created.aggregate).toMatchObject({ type: 'task', id: t.id });
      const resolved = events.find((e) => e.type === 'task.resolved' && (e.data as any).task.id === t.id)!;
      expect(resolved.aggregate!.seq!).toBeGreaterThan(created.aggregate!.seq!);
      const order = new EventOrder();
      expect(order.accept(resolved)).toBe(true);
      expect(order.accept(created)).toBe(false); // late delivery is dropped
    } finally {
      await ab.webhooks.delete(wh.id);
    }
  }, 30_000);

  it('alerts dedup and resolve', async () => {
    const key = `sdk/${run}`;
    const a1 = await ab.alerts.trigger({ title: `Alert ${run}`, priority: 'low', dedup_key: key });
    expect(a1.status).toBe('accepted');
    const a2 = await ab.alerts.trigger({ title: `Alert ${run}`, priority: 'low', dedup_key: key });
    expect(a2.deduplicated).toBe(true);
    const r = await ab.alerts.resolve({ dedup_key: key, note: 'ok' });
    expect(r.status).toBe('accepted');
  });

  it.runIf(INGEST)('ingest token (no API key)', async () => {
    const r = await ActBell.ingest(INGEST!, { title: `Ingest ${run}`, priority: 'low', tags: ['a', 'b'] }, { baseUrl: BASE });
    expect(r.status).toBe('accepted');
  });

  // multipart/form-data is in the spec but not in the backend yet (answers 415). Set ACTBELL_IT_MULTIPART=1 once it is.
  it.runIf(INGEST && process.env.ACTBELL_IT_MULTIPART)('ingest with image (multipart)', async () => {
    const img = await ActBell.ingest(INGEST!, `Ingest image ${run}`, {
      baseUrl: BASE,
      image: { data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), filename: 'x.jpg', contentType: 'image/jpeg' },
    });
    expect(img.status).toBe('accepted');
  });

  it('typed errors', async () => {
    await expect(ab.tasks.get('tsk_00000000000000000000000000000000')).rejects.toBeInstanceOf(NotFoundError);
    await expect(ab.tasks.create({ title: '' })).rejects.toBeInstanceOf(ValidationError);
  });
});
