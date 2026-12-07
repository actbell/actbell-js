export interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  rawBody: BodyInit | null | undefined;
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;

/** fetch stub: replies in order (last one repeats), records every call. */
export function mockFetch(...replies: Reply[]) {
  const calls: Call[] = [];
  const fn = async (url: string, init: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    let body: unknown = init.body;
    if (typeof init.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ url, method: init.method ?? 'GET', headers, body, rawBody: init.body });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    if (r instanceof Error) throw r;
    const status = r.status ?? 200;
    const isProblem = status >= 400;
    return new Response(status === 204 || r.body === undefined ? null : JSON.stringify(r.body), {
      status,
      headers: { 'content-type': isProblem ? 'application/problem+json' : 'application/json', ...r.headers },
    });
  };
  return Object.assign(fn, { calls });
}

export const TASK = {
  id: 'tsk_01JEXAMPLE7Q', object: 'task', project_id: 'prj_a', type: null, number: 7, title: 'Pump', description: null,
  status: 'open', priority: 'high', assignees: [], tags: [], fields: {}, attachments: [], actions: [], dedup_key: null,
  occurrence_count: 1, metadata: {}, due_at: null, acknowledged_at: null, acknowledged_by: null, resolved_at: null,
  resolved_by: null, created_by: { kind: 'api_key', id: 'key_1' }, created_at: '2026-12-06T00:00:00Z',
  updated_at: '2026-12-06T00:00:00Z', etag: 'W/"1"', app_url: 'https://app.actbell.com/t/tsk_01JEXAMPLE7Q',
};
