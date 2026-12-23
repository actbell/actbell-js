/**
 * Verify ActBell webhooks (Standard Webhooks, HMAC-SHA256).
 * Uses Web Crypto only, so it runs on Node 20+, Bun, Deno, Cloudflare Workers and Vercel Edge.
 */
import { WebhookVerificationError } from './errors.js';
import type { EventAggregate, WebhookEvent, WebhookEventType } from './types.js';

export type HeaderSource =
  | Headers
  | Record<string, string | string[] | undefined>
  | { get(name: string): string | null | undefined };

export interface VerifyOptions {
  /** Max age of `webhook-timestamp`, in seconds. Default 300 (5 minutes). */
  toleranceSeconds?: number;
  /** Override "now" (unix seconds), for tests. */
  now?: number;
}

const encoder = new TextEncoder();

function header(headers: HeaderSource, name: string): string | undefined {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  const rec = headers as Record<string, string | string[] | undefined>;
  const key = Object.keys(rec).find((k) => k.toLowerCase() === name);
  const v = key === undefined ? undefined : rec[key];
  return Array.isArray(v) ? v[0] : v;
}

function toBytes(payload: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof payload === 'string') return encoder.encode(payload);
  return payload instanceof Uint8Array ? payload : new Uint8Array(payload);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function secretBytes(secret: string): Uint8Array {
  const raw = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  try {
    return base64ToBytes(raw);
  } catch {
    throw new WebhookVerificationError('Webhook secret is not valid base64 (expected whsec_...)');
  }
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmac(secret: string, msgId: string, timestamp: number, payload: Uint8Array): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey('raw', secretBytes(secret) as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const prefix = encoder.encode(`${msgId}.${timestamp}.`);
  const data = new Uint8Array(prefix.length + payload.length);
  data.set(prefix, 0);
  data.set(payload, prefix.length);
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, data as BufferSource);
  return bytesToBase64(new Uint8Array(sig));
}

/**
 * Build the `webhook-signature` value (`v1,<base64>`). Useful to test your own handler.
 */
export async function signWebhook(
  secret: string,
  msgId: string,
  timestamp: number,
  payload: string | Uint8Array | ArrayBuffer,
): Promise<string> {
  return `v1,${await hmac(secret, msgId, timestamp, toBytes(payload))}`;
}

/**
 * Check the signature and timestamp, then return the parsed event.
 *
 * Pass the **raw** request body (string or bytes), not a re-serialized JSON object.
 * `secret` can be one `whsec_...` value or several (during rotation, any match passes).
 * Throws `WebhookVerificationError` when the check fails.
 *
 * ```ts
 * app.post('/actbell', express.raw({ type: 'application/json' }), async (req, res) => {
 *   const event = await verifyWebhook(req.body, req.headers, process.env.ACTBELL_WEBHOOK_SECRET!);
 *   if (event.type === 'task.resolved') console.log(event.data.task.title);
 *   res.sendStatus(204);
 * });
 * ```
 */
export async function verifyWebhook<E = WebhookEvent>(
  payload: string | Uint8Array | ArrayBuffer,
  headers: HeaderSource,
  secret: string | string[],
  options: VerifyOptions = {},
): Promise<E> {
  const id = header(headers, 'webhook-id');
  const tsRaw = header(headers, 'webhook-timestamp');
  const sigHeader = header(headers, 'webhook-signature');
  if (!id || !tsRaw || !sigHeader) throw new WebhookVerificationError('Missing webhook-id, webhook-timestamp or webhook-signature header');

  const ts = Number(tsRaw);
  if (!Number.isInteger(ts)) throw new WebhookVerificationError('Invalid webhook-timestamp');
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? 300;
  if (Math.abs(now - ts) > tolerance) throw new WebhookVerificationError('Webhook timestamp is too old or too far in the future');

  const bytes = toBytes(payload);
  const secrets = Array.isArray(secret) ? secret : [secret];
  if (!secrets.length) throw new WebhookVerificationError('No webhook secret given');
  const candidates = sigHeader
    .split(' ')
    .map((p) => p.split(','))
    .filter(([v, s]) => v === 'v1' && s)
    .map(([, s]) => s!);

  for (const sec of secrets) {
    const expected = await hmac(sec, id, ts, bytes);
    if (candidates.some((c) => timingSafeEqual(c, expected))) {
      const text = new TextDecoder().decode(bytes);
      try {
        return JSON.parse(text) as E;
      } catch {
        throw new WebhookVerificationError('Signature is valid but the body is not JSON');
      }
    }
  }
  throw new WebhookVerificationError('No matching webhook signature');
}

/** Every event type a webhook endpoint can subscribe to (event contract v1). */
export const WEBHOOK_EVENT_TYPES: readonly WebhookEventType[] = Object.freeze([
  'task.created', 'task.updated', 'task.acknowledged', 'task.escalated', 'task.resolved',
  'task.action_triggered', 'comment.created', 'call.completed', 'board.action_triggered',
] as const);

/**
 * Webhooks (and the live stream) can arrive out of order or twice. `EventOrder` remembers, per aggregate
 * (`task:tsk_…`), the highest `aggregate.seq` seen and the last event ids, and tells you whether to apply an event.
 *
 * ```ts
 * const order = new EventOrder();
 * if (!order.accept(event)) return res.sendStatus(204); // duplicate or older than what we have
 * ```
 *
 * Events without `aggregate.seq` (older events, comments, calls) are only de-duplicated by `id`.
 * State is in memory: keep one instance per process, or store `seqOf()` yourself for several processes.
 */
export class EventOrder {
  private readonly seqs = new Map<string, number>();
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];

  /** `maxIds`: how many recent event ids to remember for de-duplication. */
  constructor(private readonly maxIds = 10_000) {}

  /** true = new and not older than what you have; it is recorded. false = skip it. */
  accept(event: { id: string; aggregate?: EventAggregate | null }): boolean {
    if (this.seen.has(event.id)) return false;
    const a = event.aggregate;
    if (a && typeof a.seq === 'number') {
      const key = `${a.type}:${a.id}`;
      const last = this.seqs.get(key);
      if (last !== undefined && a.seq < last) return false;
      this.seqs.set(key, a.seq);
    }
    this.seen.add(event.id);
    this.order.push(event.id);
    while (this.order.length > this.maxIds) this.seen.delete(this.order.shift()!);
    return true;
  }

  /** Highest seq seen for an aggregate, or undefined. */
  seqOf(type: EventAggregate['type'], id: string): number | undefined {
    return this.seqs.get(`${type}:${id}`);
  }
}
