/**
 * actbell CLI.
 *   npx actbell send "Line 2 stopped"            (uses ACTBELL_INGEST_URL / --token, or API key + project)
 *   npx actbell resolve line2/stop
 *   npx actbell task create --title "Check pump" --priority high
 */
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { parseArgs } from 'node:util';
import { ActBell } from './client.js';
import { APIError, ActBellError } from './errors.js';
import type { Priority, TaskStatus } from './types.js';
import { VERSION } from './version.js';

const HELP = `actbell ${VERSION} — send alerts and tasks to the ActBell app

Usage:
  actbell send <message...>         Ring people: create (or re-fire) an alert
  actbell resolve <dedup_key>       Close the alert bound to dedup_key
  actbell task create --title <t>   Create a task
  actbell task list                 List open tasks
  actbell task get <task_id>
  actbell task resolve <task_id> [--note <text>]
  actbell projects                  List projects the key can see
  actbell whoami                    Show key, org, scopes

Options for send:
  -t, --title <text>        Title (default: the message)
  -m, --message <text>      Longer text (default: the message when --title is set)
  -p, --priority <level>    critical | high | normal | low
  -k, --dedup-key <key>     Same key while open = no new task (counts repeats)
      --tag <a,b>           Tags, comma separated
      --image <file>        Attach a photo (ingest token only)
      --click-url <url>     Link to open from the alert (ingest token only)
  Use "-" as the message to read it from stdin.

Auth (pick one):
      --token <ing_...|url> Ingest token or full ingest URL. Env: ACTBELL_INGEST_URL / ACTBELL_INGEST_TOKEN
      --api-key <key>       tk_live_... or tk_test_... Env: ACTBELL_API_KEY
      --project <id>        Project for API key calls. Env: ACTBELL_PROJECT_ID

Other:
      --base-url <url>      Env: ACTBELL_BASE_URL (default https://api.actbell.com/v1)
      --json                Print the raw JSON response
  -h, --help
  -v, --version

Examples:
  export ACTBELL_INGEST_URL=https://api.actbell.com/v1/ingest/ing_xxxxxxxxxxxxxxxxxxxxxxxx
  npx actbell send "Backup finished"
  df -h | npx actbell send - --title "Disk report"
  npx actbell send "Press P-07 overheat" -p critical -k line2/p07/overheat --api-key tk_live_... --project prj_factory_a
`;

const PRIORITIES = new Set(['critical', 'high', 'normal', 'low']);

class UsageError extends Error {}

export interface CliIO {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env: Record<string, string | undefined>;
  readStdin: () => Promise<string>;
  fetch?: typeof fetch;
}

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const MIME: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

export async function run(argv: string[], io: CliIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        title: { type: 'string', short: 't' },
        message: { type: 'string', short: 'm' },
        priority: { type: 'string', short: 'p' },
        'dedup-key': { type: 'string', short: 'k' },
        tag: { type: 'string' },
        image: { type: 'string' },
        'click-url': { type: 'string' },
        note: { type: 'string' },
        status: { type: 'string' },
        assignee: { type: 'string' },
        description: { type: 'string' },
        limit: { type: 'string' },
        token: { type: 'string' },
        'api-key': { type: 'string' },
        project: { type: 'string' },
        'base-url': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (e) {
    io.stderr(`${(e as Error).message}\nRun "actbell --help" for usage.\n`);
    return 2;
  }
  const { values: o, positionals } = parsed;
  if (o.version) {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  const [cmd, ...rest] = positionals;
  if (o.help || !cmd) {
    io.stdout(HELP);
    return o.help ? 0 : 2;
  }

  const env = io.env;
  const baseUrl = o['base-url'] ?? env.ACTBELL_BASE_URL;
  const ingest = o.token ?? env.ACTBELL_INGEST_URL ?? env.ACTBELL_INGEST_TOKEN;
  const apiKey = o['api-key'] ?? env.ACTBELL_API_KEY;
  const projectId = o.project ?? env.ACTBELL_PROJECT_ID;
  const print = (value: unknown, human: string) => io.stdout(o.json ? `${JSON.stringify(value, null, 2)}\n` : `${human}\n`);
  const client = () => {
    if (!apiKey) throw new UsageError('This command needs an API key: --api-key or ACTBELL_API_KEY');
    return new ActBell({ apiKey, baseUrl, projectId, fetch: io.fetch });
  };
  const priority = (): Priority | undefined => {
    if (o.priority === undefined) return undefined;
    if (!PRIORITIES.has(o.priority)) throw new UsageError('--priority must be critical, high, normal or low');
    return o.priority as Priority;
  };
  const tags = o.tag ? o.tag.split(',').map((t) => t.trim()).filter(Boolean) : undefined;

  try {
    switch (cmd) {
      case 'send': {
        let text = rest.join(' ');
        if (text === '-') text = (await io.readStdin()).trim();
        const title = (o.title ?? text).slice(0, 200);
        const message = o.message ?? (o.title ? text : undefined);
        if (!title) throw new UsageError('Nothing to send. Usage: actbell send "message"');
        const pr = priority();
        let res;
        if (ingest) {
          let image;
          if (o.image) {
            const data = await readFile(o.image);
            image = { data: new Uint8Array(data), filename: basename(o.image), contentType: MIME[extname(o.image).toLowerCase()] ?? 'image/jpeg' };
          }
          res = await ActBell.ingest(
            ingest,
            { title, message: message || undefined, priority: pr, tags, dedup_key: o['dedup-key'], click_url: o['click-url'] },
            { baseUrl, image, fetch: io.fetch },
          );
        } else if (apiKey) {
          if (o.image || o['click-url']) throw new UsageError('--image and --click-url need an ingest token (--token)');
          if (!projectId) throw new UsageError('With an API key, set --project or ACTBELL_PROJECT_ID');
          res = await client().alerts.trigger({ title, description: message || undefined, priority: pr, tags, dedup_key: o['dedup-key'] });
        } else {
          throw new UsageError('No credentials. Set ACTBELL_INGEST_URL (simplest) or ACTBELL_API_KEY + ACTBELL_PROJECT_ID.');
        }
        print(res, `Sent${res.deduplicated ? ' (merged into open task)' : ''}: ${res.task_id ?? res.event_id}`);
        return 0;
      }
      case 'resolve': {
        const key = rest[0] ?? o['dedup-key'];
        if (!key) throw new UsageError('Usage: actbell resolve <dedup_key> [--note text]');
        let res;
        if (ingest && !apiKey) {
          res = await ActBell.ingest(ingest, { dedup_key: key, action: 'resolve', message: o.note }, { baseUrl, fetch: io.fetch });
        } else {
          if (!projectId) throw new UsageError('Set --project or ACTBELL_PROJECT_ID');
          res = await client().alerts.resolve({ dedup_key: key, note: o.note });
        }
        print(res, `Resolved: ${key}`);
        return 0;
      }
      case 'whoami': {
        const me = await client().me();
        print(me, `${me.name} (${me.mode}) — org ${me.org.name}\nscopes: ${me.scopes.join(', ')}\nprojects: ${me.project_ids.length ? me.project_ids.join(', ') : 'all'}`);
        return 0;
      }
      case 'projects': {
        const page = await client().projects.list();
        print(page, page.data.map((p) => `${p.id}\t${p.kind}\t${p.name}`).join('\n') || '(no projects)');
        return 0;
      }
      case 'task': {
        const [sub, id] = rest;
        const c = client();
        if (sub === 'create') {
          if (!o.title) throw new UsageError('Usage: actbell task create --title <text> [--priority p] [--assignee user_id|email]');
          const assignee = o.assignee
            ? [o.assignee.includes('@') ? { email: o.assignee } : o.assignee.startsWith('usr_') ? { user_id: o.assignee } : { external_id: o.assignee }]
            : undefined;
          const t = await c.tasks.create({ title: o.title, description: o.description ?? o.message, priority: priority(), tags, assignees: assignee });
          print(t, `Created #${t.number} ${t.id} — ${t.title}\n${t.app_url ?? ''}`.trim());
          return 0;
        }
        if (sub === 'list') {
          const page = await c.tasks.list({
            project_id: projectId,
            status: (o.status?.split(',') as TaskStatus[]) ?? ['open', 'acknowledged', 'in_progress', 'waiting'],
            priority: priority(),
            tag: tags?.[0],
            limit: o.limit ? Number(o.limit) : undefined,
          });
          print(page, page.data.map((t) => `${t.id}\t${t.status}\t${t.priority}\t${t.title}`).join('\n') || '(no tasks)');
          return 0;
        }
        if (sub === 'get' && id) {
          const t = await c.tasks.get(id);
          print(t, `${t.id} #${t.number} [${t.status}/${t.priority}] ${t.title}\n${t.description ?? ''}`.trim());
          return 0;
        }
        if (sub === 'resolve' && id) {
          const t = await c.tasks.resolve(id, o.note);
          print(t, `Resolved ${t.id}`);
          return 0;
        }
        throw new UsageError('Usage: actbell task create|list|get <id>|resolve <id>');
      }
      default:
        throw new UsageError(`Unknown command "${cmd}". Run "actbell --help".`);
    }
  } catch (e) {
    if (e instanceof UsageError || e instanceof TypeError) {
      io.stderr(`${e.message}\n`);
      return 2;
    }
    if (e instanceof APIError) {
      io.stderr(`Error ${e.message}${e.errors.length ? `\n${e.errors.map((x) => `  ${x.pointer}: ${x.message}`).join('\n')}` : ''}${e.requestId ? `\nrequest_id: ${e.requestId}` : ''}\n`);
      return 1;
    }
    if (e instanceof ActBellError) {
      io.stderr(`${e.message}\n`);
      return 1;
    }
    throw e;
  }
}
