import * as Sentry from '@sentry/nextjs';
import { FROM_EMAIL, escapeHtml, getResendClient } from '@/lib/email';
import { redis } from '@/lib/redisClient';

// Internal monitoring emails (reconciliation report, webhook alerts, job
// failures, email-health alerts, failed-confirmation digest). Recipients come
// ONLY from HN_ALERT_EMAILS (comma-separated, internal). There is deliberately
// no fallback to STAFF_EMAIL: if it is unset, an error is logged instead of
// emailing the kitchen staff. Never sent to customers.
export function alertRecipients(): string[] {
  const list = (process.env.HN_ALERT_EMAILS || '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  if (list.length === 0) console.error('HN_ALERT_EMAILS is not set: monitoring alerts cannot be emailed');
  return list;
}

// Sends an internal alert. Never throws. Returns whether it was sent.
export async function sendAlertEmail(subject: string, html: string): Promise<boolean> {
  const to = alertRecipients();
  const resend = getResendClient();
  if (!resend || to.length === 0) {
    console.error('Alert not sent (no Resend key or no recipients):', subject);
    return false;
  }
  try {
    const { error } = await resend.emails.send({ from: `Hungry Nomad Alerts <${FROM_EMAIL}>`, to, subject, html });
    if (error) {
      console.error('Alert email rejected by Resend', error.name, error.message, subject);
      return false;
    }
    return true;
  } catch (thrown) {
    console.error('Alert email failed', thrown);
    return false;
  }
}

// True the first time `key` is seen within `ttlSeconds` (used to dedupe alerts).
// Without Redis, returns true only when `allowWithoutRedis` (so a missing Redis
// cannot cause an alert flood).
export async function firstTime(key: string, ttlSeconds: number, allowWithoutRedis = false): Promise<boolean> {
  if (!redis) return allowWithoutRedis;
  try {
    const res = await redis.set(`alert:${key}`, '1', { nx: true, ex: ttlSeconds });
    return res === 'OK';
  } catch {
    return allowWithoutRedis;
  }
}

// Tells the alert recipients that a scheduled job itself failed (throttled to
// one email per job per hour) and reports it to Sentry.
export async function notifyJobFailure(job: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Job failed: ${job}`, error);
  Sentry.captureException(error instanceof Error ? error : new Error(message), { tags: { job } });
  if (await firstTime(`job-failure:${job}`, 3600, true)) {
    await sendAlertEmail(
      `Hungry Nomad: scheduled job FAILED (${job})`,
      `<p>The scheduled job <strong>${escapeHtml(job)}</strong> failed.</p><p>${escapeHtml(message).slice(0, 500)}</p>`
    );
  }
}
