import { Resend } from 'resend';
import * as Sentry from '@sentry/nextjs';
import { recordEmailFailure, clearEmailFailure } from '@/lib/emailFailures';

let resend: Resend | null = null;

// Constructed lazily — Resend's constructor throws when the key is missing,
// and Next.js imports this module at build time to collect page data, so
// building without RESEND_API_KEY set would otherwise crash the build even
// though every caller here already tolerates the key being absent.
export function getResendClient(): Resend | null {
  if (!process.env.RESEND_API_KEY) return null;
  if (!resend) resend = new Resend(process.env.RESEND_API_KEY);
  return resend;
}

export const FROM_EMAIL = process.env.ORDER_EMAIL_FROM || 'onboarding@resend.dev';
const STAFF_EMAIL = process.env.STAFF_EMAIL;
// STAFF_EMAIL supports a comma-separated list of recipients.
export const STAFF_EMAILS = (STAFF_EMAIL || '')
  .split(',')
  .map((email) => email.trim())
  .filter(Boolean);

// Escapes user-supplied strings before they're interpolated into HTML email
// templates, to prevent HTML/markup injection via order fields (name,
// address, item names, etc).
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface OrderEmailItem {
  product_name: string;
  quantity: number;
  price_at_time: number;
}

export interface OrderEmailDetails {
  id: number | string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  customer_address: string;
  delivery_lga?: string | null;
  total_amount: number;
}

function renderItemsTable(items: OrderEmailItem[]) {
  const rows = items
    .map(
      (item) => `
        <tr>
          <td style="padding:6px 0;">${escapeHtml(item.product_name)} &times;${item.quantity}</td>
          <td style="padding:6px 0; text-align:right;">&#8358;${(item.price_at_time * item.quantity).toLocaleString()}</td>
        </tr>`
    )
    .join('');
  return `<table style="width:100%; border-collapse:collapse;">${rows}</table>`;
}

export interface ConfirmationEmailResult {
  ok: boolean;
  emailId?: string;
  error?: string;
}

const CONFIRMATION_RETRY_DELAY_MS = 1500;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeResendError(error: { name?: string; message?: string; statusCode?: number | null }) {
  return `${error.name ?? 'error'}${error.statusCode ? ` (${error.statusCode})` : ''}: ${error.message ?? 'unknown'}`;
}

// Sends the customer's order confirmation. Never throws. Resend's SDK does
// NOT throw on API failures: it resolves with { data, error }, so `error` must
// be checked or failures (unverified sender, bad key, 403/422) vanish silently.
// One retry after a short backoff; the idempotency key stops a double send if
// the first attempt actually went through but its response was lost. If it
// still fails, the failure is logged, sent to Sentry and recorded (see
// emailFailures.ts) so staff can see it and resend manually.
export async function sendOrderConfirmationEmail(
  order: OrderEmailDetails,
  items: OrderEmailItem[],
  options: { manual?: boolean } = {}
): Promise<ConfirmationEmailResult> {
  const resend = getResendClient();
  if (!resend) {
    const reason = 'RESEND_API_KEY not set';
    console.error(`${reason}: skipping customer confirmation email`, { order_id: order.id });
    await recordEmailFailure(order, reason);
    return { ok: false, error: reason };
  }

  const payload = {
    from: `Hungry Nomad <${FROM_EMAIL}>`,
    to: order.customer_email,
    subject: `Order Confirmed – Hungry Nomad #${order.id}`,
    html: `
        <h2>Thanks for your order, ${escapeHtml(order.customer_name)}!</h2>
        <p>Your order <strong>#${order.id}</strong> is confirmed and being prepared.</p>
        ${renderItemsTable(items)}
        <p style="margin-top:16px;"><strong>Total: &#8358;${order.total_amount.toLocaleString()}</strong></p>
        <p>Delivering to: ${escapeHtml(order.customer_address)}${order.delivery_lga ? `, ${escapeHtml(order.delivery_lga)}` : ''}</p>
      `,
  };
  // A manual resend must not be swallowed by the key used for the original send.
  const idempotencyKey = options.manual
    ? `order-confirmation/${order.id}/manual-${Date.now()}`
    : `order-confirmation/${order.id}`;

  let lastError = 'unknown error';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { data, error } = await resend.emails.send(payload, { idempotencyKey });
      if (!error) {
        console.info('Customer confirmation email sent', { order_id: order.id, email_id: data?.id, attempt });
        await clearEmailFailure(order.id);
        return { ok: true, emailId: data?.id };
      }
      lastError = describeResendError(error);
    } catch (thrown) {
      lastError = thrown instanceof Error ? thrown.message : String(thrown);
    }
    console.error('Customer confirmation email attempt failed', { order_id: order.id, attempt, error: lastError });
    if (attempt === 1) await sleep(CONFIRMATION_RETRY_DELAY_MS);
  }

  Sentry.captureException(new Error(`Customer confirmation email failed: ${lastError}`), {
    tags: { email: 'customer_confirmation' },
    extra: { order_id: order.id, from: FROM_EMAIL },
  });
  await recordEmailFailure(order, lastError);
  return { ok: false, error: lastError };
}

// Currently unused: staff order alerts are now sent by the Supabase
// send-order-email edge function through the paid-order trigger. Kept (and
// tested) in case the shop ever needs to send them directly again.
export async function sendStaffOrderAlertEmail(order: OrderEmailDetails, items: OrderEmailItem[]) {
  const resend = getResendClient();
  if (!resend || STAFF_EMAILS.length === 0) {
    console.warn('RESEND_API_KEY or STAFF_EMAIL not set — skipping staff order alert email');
    return;
  }
  try {
    await resend.emails.send({
      from: `Hungry Nomad Orders <${FROM_EMAIL}>`,
      to: STAFF_EMAILS,
      subject: `New Paid Order #${order.id} – ₦${order.total_amount.toLocaleString()}`,
      html: `
        <h2>New order received</h2>
        <p><strong>${escapeHtml(order.customer_name)}</strong> — ${escapeHtml(order.customer_phone)}</p>
        <p>Deliver to: ${escapeHtml(order.customer_address)}${order.delivery_lga ? `, ${escapeHtml(order.delivery_lga)}` : ''}</p>
        ${renderItemsTable(items)}
        <p style="margin-top:16px;"><strong>Total: &#8358;${order.total_amount.toLocaleString()}</strong></p>
      `,
    });
  } catch (error) {
    console.error('Failed to send staff order alert email:', error);
  }
}
