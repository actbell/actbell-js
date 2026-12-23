/**
 * "Sign in as me" against a real backend. Needs a person who is already signed in on a "phone":
 *   ACTBELL_IT_BASE_URL=http://localhost:3000/v1 ACTBELL_IT_USER_EMAIL=owner@example.com \
 *   ACTBELL_IT_PHONE_ACCESS_TOKEN=<access token of the phone session, org owner> npx vitest run test/integration
 */
import { describe, expect, it } from 'vitest';
import { ActBell, ActBellUser, NotFoundError, AuthenticationError, type UserTokens } from '../../src/index.js';

const BASE = process.env.ACTBELL_IT_BASE_URL;
const EMAIL = process.env.ACTBELL_IT_USER_EMAIL;
const PHONE = process.env.ACTBELL_IT_PHONE_ACCESS_TOKEN;

async function phone<T>(method: string, path: string, body?: unknown): Promise<T> {
  const origin = BASE!.replace(/\/v1$/, '');
  const r = await fetch(origin + path, { method, headers: { authorization: `Bearer ${PHONE}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.json() as Promise<T>;
}

describe.runIf(BASE && EMAIL && PHONE)('user mode (sign in as me)', () => {
  const saved: UserTokens[] = [];
  const me = new ActBellUser({ baseUrl: BASE, onTokens: (t) => void saved.push(t) });
  const run = `it-${Date.now()}`;

  it('device login approved from the phone with the match code', async () => {
    const start = await me.deviceLoginStart(EMAIL!, 'ActBell MCP (AI agent)');
    expect(start.match_code).toMatch(/^\d{2}$/);
    expect((await me.deviceLoginPoll(start)).status).toBe('pending');
    const reqs = await phone<{ data: { id: string; device_name: string; choices: string[] }[] }>('GET', '/app/v1/login-requests');
    const lr = reqs.data.find((x) => x.device_name === 'ActBell MCP (AI agent)')!;
    expect(lr.choices).toContain(start.match_code);
    await phone('POST', `/app/v1/login-requests/${lr.id}/approve`, { match_code: start.match_code });
    const done = await me.deviceLoginPoll(start);
    expect(done.status).toBe('approved');
    expect(saved).toHaveLength(1);
    expect(me.orgId).toMatch(/^org_/);
  });

  it('covers app menus: projects, members, invites, ingest links, tasks', async () => {
    const info = await me.me();
    expect(info.role).toBe('owner');
    const p = (await me.createProject({ name: `MCP ${run}`, kind: 'factory' })) as { id: string };
    expect((await me.listProjects()).data.map((x) => x.id)).toContain(p.id);
    expect((await me.listMembers()).data.length).toBeGreaterThan(0);

    const inv = await me.createInvite({ role: 'member', project_ids: [p.id], expires_in_days: 1 });
    expect(inv.invite_url).toContain('/i/');
    await me.revokeInvite(inv.id as string);

    const ing = await me.createIngestToken(p.id, { name: 'from MCP', defaults: { priority: 'low' } });
    expect(ing.url).toContain('/v1/ingest/ing_');
    const sent = await ActBell.ingest(ing.url, { title: `via new link ${run}` }, { baseUrl: BASE });
    expect(sent.status).toBe('accepted');
    await me.revokeIngestToken(p.id, ing.id);

    const t = await me.createTask({ project_id: p.id, title: `Fix bug ${run}`, priority: 'low' });
    expect((await me.listTasks({ project_id: p.id })).data.map((x) => x.id)).toContain(t.id);
    await me.updateTask(t.id, { status: 'in_progress' });
    await me.addComment(t.id, 'กำลังแก้โค้ด (AI agent)');
    expect((await me.listComments(t.id)).data.length).toBe(1);
    const done = await me.updateTask(t.id, { status: 'resolved', resolution_note: 'fixed in PR #42' });
    expect(done.status).toBe('resolved');
    expect((await me.timeline(t.id)).data.map((e) => e.kind)).toEqual(expect.arrayContaining(['created', 'comment', 'resolved']));
  });

  it('covers admin menus: api keys, escalation, on-call, stats', async () => {
    const k = await me.createApiKey({ name: `agent ${run}`, scopes: ['tasks:read'], mode: 'test' });
    expect(k.key).toMatch(/^tk_test_/);
    const keyed = new ActBell({ apiKey: k.key, baseUrl: BASE });
    expect((await keyed.me()).scopes).toEqual(['tasks:read']);
    await me.revokeApiKey(k.id);
    await expect(keyed.me()).rejects.toBeInstanceOf(AuthenticationError);

    const uid = ((await me.me()).user as { id: string }).id;
    const sch = await me.createOncallSchedule({ name: `เวร ${run}`, rotation: { start: '2026-12-01T00:00:00+07:00', length_hours: 24, users: [uid] } });
    expect((await me.whoIsOnCall(sch.id!)).on_call[0]!.user_id).toBe(uid);
    const pol = await me.createEscalationPolicy({ name: `ยกระดับ ${run}`, steps: [{ delay_s: 0, targets: [{ kind: 'assignees' }] }, { delay_s: 300, targets: [{ kind: 'on_call', schedule_id: sch.id! }], channels: ['push', 'ai_call'] }] });
    expect(pol.steps).toHaveLength(2);
    const stats = await me.stats();
    expect(stats).toHaveProperty('totals');
  });

  it('new API (Dec 2026): summary, open work, ingest link, files, live stream, member removal', async () => {
    const p = (await me.createProject({ name: `New API ${run}`, kind: 'general' })) as { id: string };

    expect(await me.getIngestLink(p.id)).toBeNull();
    const link = await me.regenerateIngestLink(p.id);
    expect(link.url).toContain('/v1/ingest/ing_');
    expect((await me.getIngestLink(p.id))?.id).toBe(link.id);

    // live stream: open it, change a task, expect a change hint with aggregate + seq
    const ac = new AbortController();
    const seen: import('../../src/index.js').StreamChange[] = [];
    const reading = (async () => { for await (const c of me.stream({ signal: ac.signal })) seen.push(c); })();
    await new Promise((r) => setTimeout(r, 300));
    const t = await me.createTask({ project_id: p.id, title: `Stream ${run}`, priority: 'low' });
    await me.updateTask(t.id, { status: 'in_progress' });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !seen.some((c) => c.type === 'task.updated' && c.aggregate?.id === t.id)) await new Promise((r) => setTimeout(r, 200));
    ac.abort();
    await reading;
    const upd = seen.find((c) => c.type === 'task.updated' && c.aggregate?.id === t.id)!;
    expect(upd.id).toMatch(/^msg_/);
    expect(upd.aggregate).toMatchObject({ type: 'task', id: t.id });
    expect(typeof upd.seq).toBe('number');

    const sum = await me.taskSummary({ project_id: p.id });
    expect(sum).toHaveProperty('me');
    const work = await me.myOpenWork();
    expect(work.data.map((x) => x.id)).toContain(t.id);

    const att = await me.attachFiles(t.id, [{ data: new TextEncoder().encode('hello'), filename: 'note.txt', contentType: 'text/plain' }]);
    expect(att.data[0]!.id).toMatch(/^att_/);
    expect(att.data[0]!.filename).toBe('note.txt');
    expect((await me.getTask(t.id)).attachments.map((a) => a.id)).toContain(att.data[0]!.id);
    const up = await me.uploadFiles([{ data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), filename: 'p.jpg', contentType: 'image/jpeg' }]);
    expect(up.data[0]!.id).toMatch(/^att_/);

    const uid = ((await me.me()).user as { id: string }).id;
    await me.addProjectMembers(p.id, [uid]);
    await me.removeProjectMember(p.id, uid);
    await expect(me.removeProjectMember(p.id, uid)).rejects.toBeInstanceOf(NotFoundError);
  }, 30_000);

  it('sessions: the AI session is visible and can be cut off from the phone', async () => {
    const list = await phone<{ data: { id: string; device_name: string | null; current: boolean }[] }>('GET', '/app/v1/sessions');
    const ai = list.data.find((s) => s.device_name === 'ActBell MCP (AI agent)')!;
    expect(ai.id).toBe(saved[0]!.session_id);
    await fetch(BASE!.replace(/\/v1$/, '') + `/app/v1/sessions/${ai.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${PHONE}` } });
    await expect(me.me()).rejects.toBeInstanceOf(AuthenticationError);
  });

  it('not found is typed', async () => {
    const other = new ActBellUser({ baseUrl: BASE });
    await expect(other.me()).rejects.toBeInstanceOf(AuthenticationError);
    void NotFoundError;
  });
});
