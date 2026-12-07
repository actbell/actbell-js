import { describe, expect, it } from 'vitest';
import { ActBell, parseIngestTarget } from '../src/index.js';
import { mockFetch } from './helpers.js';

const TOKEN = 'ing_' + 'a'.repeat(24);
const ok = { status: 202, body: { status: 'accepted', event_id: 'evt_1', dedup_key: 'k', task_id: 'tsk_1', deduplicated: false } };

describe('ingest', () => {
  it('parses tokens and URLs', () => {
    expect(parseIngestTarget(TOKEN)).toEqual({ token: TOKEN });
    expect(parseIngestTarget(`https://api.actbell.com/v1/ingest/${TOKEN}`)).toEqual({ baseUrl: 'https://api.actbell.com/v1', token: TOKEN });
    expect(() => parseIngestTarget('tk_live_x')).toThrow(TypeError);
    expect(() => parseIngestTarget('https://x.example/foo')).toThrow(TypeError);
  });

  it('sends JSON without Authorization', async () => {
    const f = mockFetch(ok);
    const r = await ActBell.ingest(`http://localhost:3000/v1/ingest/${TOKEN}`, { title: 'Hi', tags: ['a', 'b'], priority: 'high' }, { fetch: f });
    expect(r.task_id).toBe('tsk_1');
    const c = f.calls[0]!;
    expect(c.url).toBe(`http://localhost:3000/v1/ingest/${TOKEN}`);
    expect(c.headers.authorization).toBeUndefined();
    expect(c.body).toEqual({ title: 'Hi', tags: 'a,b', priority: 'high' });
  });

  it('sends multipart when an image is attached', async () => {
    const f = mockFetch(ok);
    await ActBell.ingest(TOKEN, 'Gate 3', { fetch: f, image: { data: new Uint8Array([1, 2, 3]), filename: 'cam.png', contentType: 'image/png' } });
    const form = f.calls[0]!.rawBody as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get('title')).toBe('Gate 3');
    const img = form.get('image') as File;
    expect(img.name).toBe('cam.png');
    expect(img.type).toBe('image/png');
    expect(f.calls[0]!.headers['content-type']).toBeUndefined(); // fetch sets the boundary
  });
});
