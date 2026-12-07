import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { APIError, ActBellError, type Priority } from 'actbell';
import { z } from 'zod';

export type Permission = 'read' | 'write' | 'admin';

export interface McpConfig {
  /**
   * What the agent may do. `read`: only read. `write` (default): also create/update tasks, alerts, comments.
   * `admin`: also settings (projects, members, invites, ingest links, API keys, webhooks, escalation, on-call).
   * In user mode the person's own role is still enforced by the server.
   */
  permissions?: Permission;
  /** @deprecated use permissions: 'read' */
  readOnly?: boolean;
  /** Allow `critical` priority (rings phones through Do Not Disturb). Off by default. */
  allowCritical?: boolean;
  /** If set, the agent can only touch these project ids. */
  allowedProjects?: string[];
  /** Default project when the agent leaves `project_id` out. */
  defaultProjectId?: string;
}

export function permissionOf(config: McpConfig): Permission {
  if (config.readOnly) return 'read';
  return config.permissions ?? 'write';
}

export function configFromEnv(env: Record<string, string | undefined>): McpConfig {
  const flag = (v?: string) => v === '1' || v?.toLowerCase() === 'true';
  const projects = env.ACTBELL_MCP_PROJECTS?.split(',').map((s) => s.trim()).filter(Boolean);
  const perm = env.ACTBELL_MCP_PERMISSIONS?.trim().toLowerCase();
  if (perm && !['read', 'write', 'admin'].includes(perm)) throw new Error('ACTBELL_MCP_PERMISSIONS must be read, write or admin');
  return {
    permissions: flag(env.ACTBELL_MCP_READ_ONLY) ? 'read' : ((perm as Permission | undefined) ?? 'write'),
    allowCritical: flag(env.ACTBELL_MCP_ALLOW_CRITICAL),
    allowedProjects: projects?.length ? projects : undefined,
    defaultProjectId: env.ACTBELL_PROJECT_ID,
  };
}

export class ToolInputError extends Error {}

export const PriorityEnum = z.enum(['critical', 'high', 'normal', 'low']);
export const StatusEnum = z.enum(['open', 'acknowledged', 'in_progress', 'waiting', 'resolved', 'cancelled']);
export const AssigneeSchema = z
  .object({
    user_id: z.string().optional(),
    external_id: z.string().optional().describe('Employee code from HR'),
    team_id: z.string().optional().describe('Notifies everyone on duty in the team'),
    email: z.string().optional(),
  })
  .describe('Give exactly one of user_id, external_id, team_id, email');
export const JsonObject = z.record(z.string(), z.unknown());

export const READ = { readOnlyHint: true, openWorldHint: true } as const;
export const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

export const EXPERIMENTAL_404 = 'Templates and Action Boards are not enabled on this ActBell server yet (experimental API).';

export function ok(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value ?? { ok: true }, null, 2) }] };
}

export function fail(err: unknown, notFoundHint?: string): CallToolResult {
  let text: string;
  if (err instanceof APIError) {
    const lines = [`ActBell API error ${err.status}${err.code ? ` (${err.code})` : ''}: ${err.problem.detail ?? err.problem.title ?? 'request failed'}`];
    for (const e of err.errors) lines.push(`- ${e.pointer}: ${e.message}`);
    if (err.status === 404 && notFoundHint && (!err.code || err.code === 'not_found')) lines.push(notFoundHint);
    if (err.status === 403) lines.push('Not allowed: the API key lacks the scope/project, or the signed-in person\'s role is too low.');
    if (err.status === 401) lines.push('Not signed in or the session was revoked. In user mode call sign_in again.');
    if (err.requestId) lines.push(`request_id: ${err.requestId}`);
    text = lines.join('\n');
  } else if (err instanceof ToolInputError || err instanceof ActBellError || err instanceof TypeError) {
    text = err.message;
  } else {
    text = `Unexpected error: ${(err as Error)?.message ?? String(err)}`;
  }
  return { isError: true, content: [{ type: 'text', text }] };
}

export const run =
  <A>(fn: (args: A) => Promise<unknown>, notFoundHint?: string) =>
  async (args: A): Promise<CallToolResult> => {
    try {
      return ok(await fn(args));
    } catch (e) {
      return fail(e, notFoundHint);
    }
  };

export function guards(config: McpConfig, fallbackProject?: string) {
  const project = (id?: string): string => {
    const p = id ?? config.defaultProjectId ?? fallbackProject;
    if (!p) throw new ToolInputError('project_id is required (no default project is configured). Call list_projects to find one.');
    if (config.allowedProjects && !config.allowedProjects.includes(p))
      throw new ToolInputError(`Project ${p} is not allowed for this MCP server. Allowed: ${config.allowedProjects.join(', ')}`);
    return p;
  };
  const checkPriority = <P extends Priority | undefined>(p: P): P => {
    if (p === 'critical' && !config.allowCritical)
      throw new ToolInputError('priority "critical" is disabled for AI agents on this server (set ACTBELL_MCP_ALLOW_CRITICAL=1 to enable). Use "high" instead.');
    return p;
  };
  return { project, checkPriority };
}

export const SERVER_INSTRUCTIONS =
  'ActBell is a mobile app that chases people until a job is done. Use send_alert for events from systems ' +
  '(machines, monitoring, scripts) and create_task for work assigned to people. Reuse the same dedup_key for the ' +
  'same ongoing problem so repeats are merged instead of creating new tasks, and call resolve_alert when it is fixed. ' +
  'Pick the lowest priority that fits: critical rings the phone through Do Not Disturb and must be used only for ' +
  'urgent safety or production-stopping events. When you work on a task yourself (for example fixing code), set it ' +
  'to in_progress, comment what you did, and resolve it with a resolution_note; never resolve work you did not finish.';

/** Prompt for coding/ops agents: pick up a task, do it, report back. */
export function registerWorkPrompt(server: McpServer) {
  server.registerPrompt(
    'work_on_task',
    {
      title: 'Work on an ActBell task',
      description: 'Read a task, do the work (for example fix code), and report progress and the result back to ActBell.',
      argsSchema: { task_id: z.string().describe('Task id, e.g. tsk_...') },
    },
    ({ task_id }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Work on ActBell task ${task_id}.\n` +
              `1. Call get_task to read the title, description, fields, comments and timeline.\n` +
              `2. If you start, call update_task with status "in_progress" and add_comment with your plan in one or two lines.\n` +
              `3. Do the work. Add a short comment when you reach a milestone (for example the PR link).\n` +
              `4. When done and verified, call update_task with status "resolved" and a resolution_note that says what changed and how it was checked.\n` +
              `5. If you are blocked or need a person, set status "waiting" and comment the exact question. Do not resolve unfinished work.`,
          },
        },
      ],
    }),
  );
}
