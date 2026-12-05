import { redis } from '@/lib/redisClient';

// Records Paystack webhook handler failures in Redis (last 50) so the watch job
// can alert on them. Best-effort and silent: it never changes the response the
// webhook returns.
const KEY = 'paystack:webhook-errors';

export interface WebhookError {
  kind: string;
  at: string;
  detail?: string;
}

export async function recordWebhookError(kind: string, detail?: string): Promise<void> {
  if (!redis) return;
  try {
    const entry: WebhookError = { kind, at: new Date().toISOString(), detail: detail?.slice(0, 200) };
    await redis.lpush(KEY, JSON.stringify(entry));
    await redis.ltrim(KEY, 0, 49);
  } catch {
    /* never affect the webhook */
  }
}

export async function recentWebhookErrors(): Promise<WebhookError[]> {
  if (!redis) return [];
  try {
    const raw = await redis.lrange<unknown>(KEY, 0, 49);
    return raw
      .map((r) => {
        try {
          return (typeof r === 'string' ? JSON.parse(r) : r) as WebhookError;
        } catch {
          return null;
        }
      })
      .filter((r): r is WebhookError => !!r && typeof r.kind === 'string');
  } catch {
    return [];
  }
}
