# actbell

Official JavaScript/TypeScript SDK and CLI for [ActBell](https://actbell.com): the app that rings people's phones and chases them until a job is done.

- Send alerts from machines, scripts and monitoring (`trigger` / `resolve`, with de-duplication)
- Create, update, comment on and resolve tasks
- Manage webhooks and verify their signatures (Standard Webhooks, HMAC-SHA256)
- `npx actbell send "..."` from any shell, cron job or CI pipeline
- Zero runtime dependencies. Node 20.19+, Bun, Deno; webhook verification also runs on Cloudflare Workers / edge runtimes

> Status: 0.x. The `/v1` API shape follows the public OpenAPI spec. `templates` and `boards` are new and may still change in a minor release.

## Install

```bash
npm install actbell
```

## 10-second test (no code)

In the ActBell app, create an **ingest URL** for a project, then:

```bash
export ACTBELL_INGEST_URL=https://api.actbell.com/v1/ingest/ing_xxxxxxxxxxxxxxxxxxxxxxxx
npx actbell send "Backup finished"
df -h | npx actbell send - --title "Disk report"
npx actbell send "Gate 3: unknown person" -p high --image ./cam3.jpg
```

## SDK

```ts
import { ActBell } from 'actbell';

const actbell = new ActBell({
  apiKey: process.env.ACTBELL_API_KEY, // tk_live_... or tk_test_... (sandbox)
  projectId: 'prj_factory_a',          // default project for calls that leave it out
});

// Alerts: same dedup_key while open = one task, occurrence_count goes up
await actbell.alerts.trigger({
  title: 'Press P-07 over 95°C',
  priority: 'critical',
  dedup_key: 'line2/press-07/overheat',
  fields: { temperature_c: 97.4 },
});
await actbell.alerts.resolve({ dedup_key: 'line2/press-07/overheat', note: 'Back to 72°C' });

// Tasks
const task = await actbell.tasks.create({
  title: 'Follow up ABC Co. quotation',
  assignees: [{ external_id: 'EMP-1042' }],
  due_at: '2026-12-08T17:00:00+07:00',
  actions: [{ id: 'ack', label: 'Got it', type: 'acknowledge', style: 'primary' }],
});
await actbell.tasks.addComment(task.id, 'Customer asked for a new price');
await actbell.tasks.update(task.id, { priority: 'high' }, { ifMatch: task.etag });
await actbell.tasks.resolve(task.id, 'PO received');

for await (const t of actbell.tasks.iterate({ status: ['open', 'acknowledged'] })) console.log(t.number, t.title);

// Ingest token (no API key)
await ActBell.ingest(process.env.ACTBELL_INGEST_URL!, { title: 'Line 2 stopped', priority: 'high' });
```

Priorities: `critical` rings through Do Not Disturb, `high` loud push with repeats, `normal` push, `low` silent.

### Errors and retries

Every API error is an `APIError` subclass carrying RFC 9457 problem details:

```ts
import { ValidationError, RateLimitError } from 'actbell';
try {
  await actbell.tasks.create({ title: '' });
} catch (e) {
  if (e instanceof ValidationError) console.log(e.code, e.errors); // [{ pointer: '/title', message: '...' }]
  else if (e instanceof RateLimitError) console.log('retry in', e.retryAfter, 's');
  else throw e;
}
```

A used-up plan quota is a `QuotaExceededError` (a `RateLimitError`; `e.quota` = `{ quota, limit, used }`). It is not retried unless the server says to wait 60 s or less.

Pass `{ traceId: 'job-42' }` on any call to send it as `x-request-id`: webhooks and stream events caused by that call carry it as `trace_id`.

Network errors, 408, 429 and 5xx are retried (default 2 times, honouring `Retry-After`). POST and PATCH always carry an `Idempotency-Key`, so a retry never creates a duplicate. Pass your own with `{ idempotencyKey }` to make it stable across process restarts.

Options: `apiKey`, `baseUrl`, `projectId`, `apiVersion`, `timeoutMs` (30000), `maxRetries` (2), `fetch`, `defaultHeaders`. Env fallbacks: `ACTBELL_API_KEY`, `ACTBELL_BASE_URL`, `ACTBELL_PROJECT_ID`.

API keys are server-side secrets. The client refuses to start in a browser unless you pass `dangerouslyAllowBrowser: true`.

## Webhooks

```ts
import express from 'express';
import { verifyWebhook, type ActionResponse } from 'actbell';

const app = express();
app.post('/actbell', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    event = await verifyWebhook(req.body, req.headers, process.env.ACTBELL_WEBHOOK_SECRET!);
  } catch {
    return res.sendStatus(400);
  }
  // event.id equals the webhook-id header: use it to ignore repeats
  if (event.type === 'task.action_triggered' && event.data.action_id === 'open_gate') {
    const reply: ActionResponse = { message: 'Gate opened', update: { status: 'resolved' } };
    return res.json(reply);
  }
  res.sendStatus(204);
});
```

Every event follows **event contract v1**: `id` (`msg_…`), `type`, `created_at`, `org_id`, `project_id`, `aggregate` (`{ type: 'task' | 'board', id, seq }`), `trace_id` and `data`. Types: `task.created | task.updated | task.acknowledged | task.escalated | task.resolved | task.action_triggered | comment.created | call.completed | board.action_triggered` (list in `WEBHOOK_EVENT_TYPES`), plus `webhook.ping` from "test webhook". Fields are only ever added.

Deliveries can repeat or arrive out of order. `EventOrder` drops repeats and events older than one you already applied (by `aggregate.seq`):

```ts
import { EventOrder } from 'actbell';
const order = new EventOrder();
// in the handler, after verifyWebhook:
if (!order.accept(event)) return res.sendStatus(204);
```

Pass the **raw** body. During secret rotation pass both secrets: `verifyWebhook(body, headers, [newSecret, oldSecret])`. `signWebhook()` is exported to test your handler.

Manage endpoints with `actbell.webhooks.create / list / update / delete / rotateSecret / test / listDeliveries / redeliver`.

## CLI

```
actbell send <message...>         [-t title] [-m message] [-p priority] [-k dedup_key] [--tag a,b] [--image file] [--click-url url]
actbell resolve <dedup_key>       [--note text]
actbell task create --title <t>   [-p priority] [--assignee usr_...|EMP-1|a@b.co] [--description text]
actbell task list | get <id> | resolve <id> [--note text]
actbell projects
actbell whoami
Global: --token <ing_...|url>  --api-key <key>  --project <id>  --base-url <url>  --json
```

Exit codes: `0` ok, `1` API or network error, `2` usage error.

## Act as a signed-in person (`ActBellUser`)

For personal tools and AI agents that should do what a person can do in the app and web console (projects, members, invites, alert links, API keys, escalation, on-call, reports). Sign-in is approved on the person's phone; no password or key is stored in your code.

```ts
import { ActBellUser } from 'actbell';

const me = new ActBellUser({ onTokens: (t) => saveSomewhereSafe(t) }); // refresh tokens rotate
await me.deviceLogin('you@company.com', (code) => console.log(`Tap ${code} in ActBell on your phone`));

const mine = await me.listTasks();                       // my unfinished tasks
await me.updateTask(mine.data[0]!.id, { status: 'in_progress' });
const link = await me.createIngestToken('prj_factory_a'); // link.url: shown once
const report = await me.stats({ from: '2026-12-01' });   // admins only
```

More: `taskSummary()` (home screen numbers), `myOpenWork()` (my open tasks across projects, most urgent first), `attachFiles(taskId, files)` and `uploadFiles(files)` (multipart; `att_…` ids for photo fields), `getIngestLink(projectId)` / `regenerateIngestLink(projectId)`, `removeProjectMember(projectId, userId)`.

Live changes (Server-Sent Events, `GET /app/v1/stream`): hints of what changed, so you refetch only that.

```ts
const ac = new AbortController();
for await (const c of me.stream({ signal: ac.signal })) {
  if (c.aggregate?.type === 'task') console.log(c.type, c.aggregate.id, 'version', c.seq);
}
// the stream ends when the server restarts: wait a random 1-5 s, open it again and refetch
```

The person's role is enforced by the server. They can sign the session out from their phone at any time.

## Departments, task types and boards

`actbell.departments.list(projectId)` (people: also `create / update / delete / setMembers`). `templates.list({ project_id, department_id, library })`, `templates.copy(idOrKey, { project_id, department_id })`. `boards.data(id)`, `boards.pushData(id, values)`; people: `boards.press(id, { widget_id, inputs })`, `boards.createDefault(projectId)`.


`actbell.templates.list / get / create / update / delete` and `actbell.boards.list / get / create / update / delete / validate` (also on `ActBellUser` as `user.templates` / `user.boards`, under `/app/v1`). `update(id, body, { ifMatch: version })` gives `409 version_conflict` instead of overwriting a newer save. Board writes are cleaned by the server's validator (`sanitize_report` lists what was removed); `boards.validate(doc)` shows that report without saving.

## License

MIT
