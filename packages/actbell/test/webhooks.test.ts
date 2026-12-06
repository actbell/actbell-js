import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signWebhook, verifyWebhook, WebhookVerificationError } from '../src/index.js';

const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const body = JSON.stringify({ id: 'msg_1', type: 'task.resolved', created_at: '2026-12-06T00:00:00Z', data: { task: { title: 'ก๊าซรั่ว' } } });
const now = 1_765_000_000;

/** Same algorithm as the backend (services/backend/src/lib/crypto.ts signWebhook). */
function backendSign(secret: string, id: string, ts: number, raw: string) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${ts}.${raw}`).digest('base64')}`;
}

const headers = (sig: string, ts = now) => ({ 'webhook-id': 'msg_1', 'webhook-timestamp': String(ts), 'webhook-signature': sig });

describe('verifyWebhook', () => {
  it('matches the backend signer (Thai text, string and bytes)', async () => {
    const sig = backendSign(SECRET, 'msg_1', now, body);
    expect(await signWebhook(SECRET, 'msg_1', now, body)).toBe(sig);
    const ev = await verifyWebhook<any>(body, headers(sig), SECRET, { now });
    expect(ev.data.task.title).toBe('ก๊าซรั่ว');
    await expect(verifyWebhook(new TextEncoder().encode(body), new Headers(headers(sig)), SECRET, { now })).resolves.toBeTruthy();
  });

  it('accepts any of several signatures and several secrets (rotation)', async () => {
    const other = 'whsec_' + Buffer.from('x'.repeat(24)).toString('base64');
    const sig = `v1,bogus ${backendSign(SECRET, 'msg_1', now, body)}`;
    await expect(verifyWebhook(body, headers(sig), [other, SECRET], { now })).resolves.toBeTruthy();
  });

  it('rejects tampered body, wrong secret, old timestamp, missing headers', async () => {
    const sig = backendSign(SECRET, 'msg_1', now, body);
    await expect(verifyWebhook(body + ' ', headers(sig), SECRET, { now })).rejects.toBeInstanceOf(WebhookVerificationError);
    await expect(verifyWebhook(body, headers(sig), 'whsec_' + Buffer.from('nope').toString('base64'), { now })).rejects.toThrow(/No matching/);
    await expect(verifyWebhook(body, headers(sig), SECRET, { now: now + 301 })).rejects.toThrow(/timestamp/);
    await expect(verifyWebhook(body, { 'webhook-id': 'msg_1' }, SECRET, { now })).rejects.toThrow(/Missing/);
  });

  it('reads headers case-insensitively from plain objects (Express style)', async () => {
    const sig = backendSign(SECRET, 'msg_1', now, body);
    const h = { 'Webhook-Id': 'msg_1', 'WEBHOOK-TIMESTAMP': String(now), 'webhook-signature': [sig] };
    await expect(verifyWebhook(body, h, SECRET, { now })).resolves.toBeTruthy();
  });
});
