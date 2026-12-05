import * as Sentry from '@sentry/nextjs';
import { redis } from '@/lib/redisClient';

// Orders whose customer confirmation email could not be sent (even after a
// retry). Kept in Redis (Upstash, already used for rate limiting) rather than
// in the orders table, so no schema change or live-database write is needed.
// Without Redis configured this degrades to console + Sentry only.
const KEY = 'email:confirmation-failures';

export interface EmailFailure {
  order_id: string;
  reason: string;
  failed_at: string; // ISO
  // Masked so the digest/admin list never exposes a full address.
  email_hint: string;
}

function maskEmail(email: string | undefined): string {
  if (!email || !email.includes('@')) return '';
  const [local, domain] = email.split('@');
  return `${local.slice(0, 2)}***@${domain}`;
}

export async function recordEmailFailure(
  order: { id: number | string; customer_email?: string },
  reason: string
): Promise<void> {
  if (!redis) return;
  const entry: EmailFailure = {
    order_id: String(order.id),
    reason: reason.slice(0, 300),
    failed_at: new Date().toISOString(),
    email_hint: maskEmail(order.customer_email),
  };
  try {
    await redis.hset(KEY, { [entry.order_id]: JSON.stringify(entry) });
  } catch (error) {
    console.error('Could not record email failure', { order_id: entry.order_id, error });
    Sentry.captureException(error);
  }
}

export async function clearEmailFailure(orderId: number | string): Promise<void> {
  if (!redis) return;
  try {
    await redis.hdel(KEY, String(orderId));
  } catch (error) {
    console.error('Could not clear email failure', { order_id: String(orderId), error });
  }
}

export async function listEmailFailures(): Promise<EmailFailure[]> {
  if (!redis) return [];
  try {
    const all = await redis.hgetall<Record<string, unknown>>(KEY);
    if (!all) return [];
    return Object.values(all)
      .map((v) => {
        try {
          return (typeof v === 'string' ? JSON.parse(v) : v) as EmailFailure;
        } catch {
          return null;
        }
      })
      .filter((v): v is EmailFailure => !!v && typeof v.order_id === 'string')
      .sort((a, b) => a.failed_at.localeCompare(b.failed_at));
  } catch (error) {
    console.error('Could not list email failures', error);
    return [];
  }
}
