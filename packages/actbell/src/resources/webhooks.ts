import type { HttpClient, RequestOptions } from '../http.js';
import type { ListParams, Page, WebhookDelivery, WebhookEndpoint, WebhookEndpointCreate, WebhookEndpointUpdate } from '../types.js';

const enc = encodeURIComponent;

/** Manage webhook endpoints. Needs scope `webhooks:manage`. To check signatures use `verifyWebhook()`. */
export class WebhookEndpoints {
  constructor(private readonly http: HttpClient) {}

  list(options?: RequestOptions): Promise<Page<WebhookEndpoint>> {
    return this.http.request({ method: 'GET', path: '/webhooks', options });
  }

  /** The returned `secret` (`whsec_...`) is shown only once. Store it to verify signatures. */
  create(params: WebhookEndpointCreate, options?: RequestOptions): Promise<WebhookEndpoint & { secret: string }> {
    return this.http.request({ method: 'POST', path: '/webhooks', body: params, options });
  }

  get(webhookId: string, options?: RequestOptions): Promise<WebhookEndpoint> {
    return this.http.request({ method: 'GET', path: `/webhooks/${enc(webhookId)}`, options });
  }

  update(webhookId: string, patch: WebhookEndpointUpdate, options?: RequestOptions): Promise<WebhookEndpoint> {
    return this.http.request({ method: 'PATCH', path: `/webhooks/${enc(webhookId)}`, body: patch, options });
  }

  async delete(webhookId: string, options?: RequestOptions): Promise<void> {
    await this.http.request({ method: 'DELETE', path: `/webhooks/${enc(webhookId)}`, options });
  }

  /** New secret; the old one keeps working for 24 hours (both signatures are sent). */
  rotateSecret(webhookId: string, options?: RequestOptions): Promise<{ secret: string; previous_secret_expires_at: string }> {
    return this.http.request({ method: 'POST', path: `/webhooks/${enc(webhookId)}/rotate-secret`, options });
  }

  /** Send a `ping` event to the endpoint now. */
  test(webhookId: string, options?: RequestOptions): Promise<WebhookDelivery> {
    return this.http.request({ method: 'POST', path: `/webhooks/${enc(webhookId)}/test`, options });
  }

  listDeliveries(
    webhookId: string,
    params: ListParams & { status?: 'succeeded' | 'failed' | 'pending' } = {},
    options?: RequestOptions,
  ): Promise<Page<WebhookDelivery>> {
    return this.http.request({ method: 'GET', path: `/webhooks/${enc(webhookId)}/deliveries`, query: { ...params }, options });
  }

  /** Re-send with the same `webhook-id`, so your receiver can de-duplicate. */
  async redeliver(webhookId: string, deliveryId: string, options?: RequestOptions): Promise<void> {
    await this.http.request({ method: 'POST', path: `/webhooks/${enc(webhookId)}/deliveries/${enc(deliveryId)}/redeliver`, options });
  }
}
