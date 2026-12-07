import type { HttpClient, RequestOptions } from '../http.js';
import type { AlertAccepted, IngestMessage } from '../types.js';

export interface IngestImage {
  data: Blob | ArrayBuffer | Uint8Array;
  filename?: string;
  /** image/jpeg, image/png or image/webp */
  contentType?: string;
}

const TOKEN_RE = /^ing_[A-Za-z0-9]{24,}$/;

/** Accepts `ing_...` or a full `https://.../v1/ingest/ing_...` URL. Returns `{ baseUrl?, token }`. */
export function parseIngestTarget(tokenOrUrl: string): { baseUrl?: string; token: string } {
  const s = tokenOrUrl.trim();
  if (/^https?:\/\//i.test(s)) {
    const u = new URL(s);
    const m = u.pathname.match(/^(.*)\/ingest\/([^/]+)\/?$/);
    if (!m) throw new TypeError('Ingest URL must look like https://api.actbell.com/v1/ingest/ing_...');
    return { baseUrl: `${u.origin}${m[1]}`, token: decodeURIComponent(m[2]!) };
  }
  if (!TOKEN_RE.test(s)) throw new TypeError('Ingest token must start with ing_ (or pass the full ingest URL)');
  return { token: s };
}

/**
 * The simplest way in: a write-only token in the URL, no API key.
 * Can only create/resolve alerts in the project the token is bound to.
 */
export async function sendIngest(
  http: HttpClient,
  token: string,
  message: string | IngestMessage,
  opts: { image?: IngestImage } & RequestOptions = {},
): Promise<AlertAccepted> {
  const { image, ...options } = opts;
  const msg: IngestMessage = typeof message === 'string' ? { title: message } : message;
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(msg)) {
    if (v === undefined || v === null) continue;
    fields[k] = Array.isArray(v) ? v.join(',') : String(v);
  }
  const path = `/ingest/${encodeURIComponent(token)}`;
  if (image) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    const blob =
      image.data instanceof Blob ? image.data : new Blob([image.data as BlobPart], { type: image.contentType ?? 'image/jpeg' });
    form.set('image', blob, image.filename ?? 'image.jpg');
    return http.request({ method: 'POST', path, body: form, noAuth: true, options });
  }
  return http.request({ method: 'POST', path, body: fields, noAuth: true, options });
}
