import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireCronSecret } from '@/lib/cronAuth';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { escapeHtml } from '@/lib/email';
import { notifyJobFailure, sendAlertEmail } from '@/lib/alerts';
import { confirmOrderPaid, extractOrderIdFromMetadata } from '@/lib/paystackPayment';

export const dynamic = 'force-dynamic';

// Safety net for payments the browser never confirmed (bank-transfer customers
// who close the popup, lost connections) when the Paystack webhook did not
// confirm them either. Lists recent SUCCESSFUL Paystack transactions and, for
// each, looks the order up by the order id in the transaction's metadata (NOT
// by payment_reference, which is only set once an order is confirmed). Orders
// that are still 'pending' are run through the same confirmOrderPaid() the
// webhook and verify route use: currency + amount checks, the pending->paid
// guard and the confirmation email all behave exactly as on the normal path.
// Orders that are already paid, or in any other status, are left alone.
//
// Real runs always use a fixed 72-hour window, EXCEPT an explicit one-off
// backfill: `?ids=1,2,3[&hours=N]` (max 20 order ids, N up to 720) only acts on
// the listed orders, with the same pending-only / amount / currency rules.
// `?dry_run=1&hours=N` (N up to 720, optionally with ids) only reports what a
// run would do, and writes/sends nothing. The daily cron sends neither.
const WINDOW_HOURS = 72;
const MAX_BACKFILL_IDS = 20;

type Outcome =
  | 'confirmed'
  | 'already_paid'
  | 'not_pending'
  | 'order_not_found'
  | 'amount_mismatch'
  | 'would_confirm'
  | 'would_skip_amount_mismatch'
  | 'confirm_failed';

interface PaystackTx {
  reference: string;
  amount: number;
  currency: string;
  paid_at?: string | null;
  channel?: string;
  metadata?: unknown;
  customer?: { email?: string };
}

function maskEmail(email?: string): string {
  if (!email || !email.includes('@')) return '';
  const [local, domain] = email.split('@');
  return `${local.slice(0, 2)}***@${domain}`;
}

export async function GET(request: NextRequest) {
  const denied = requireCronSecret(request);
  if (denied) return denied;
  try {
    return await run(request);
  } catch (error) {
    await notifyJobFailure('reconcile-payments', error);
    return NextResponse.json({ error: 'reconcile failed' }, { status: 500 });
  }
}

async function run(request: NextRequest): Promise<NextResponse> {

  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) return NextResponse.json({ error: 'PAYSTACK_SECRET_KEY not set' }, { status: 503 });

  const dryRun = request.nextUrl.searchParams.get('dry_run') === '1';
  const idsParam = request.nextUrl.searchParams.get('ids');
  let allowlist: Set<string> | null = null;
  if (idsParam) {
    const ids = idsParam.split(',').map((x) => x.trim()).filter(Boolean);
    if (ids.length === 0 || ids.length > MAX_BACKFILL_IDS || !ids.every((x) => /^\d+$/.test(x))) {
      return NextResponse.json({ error: `ids must be 1 to ${MAX_BACKFILL_IDS} numeric order ids` }, { status: 400 });
    }
    allowlist = new Set(ids);
  }
  // A longer look-back is only possible for a dry run or an explicit id allowlist.
  const hours = dryRun || allowlist
    ? Math.min(Math.max(Number(request.nextUrl.searchParams.get('hours')) || WINDOW_HOURS, 1), 720)
    : WINDOW_HOURS;
  const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();

  const txs: PaystackTx[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(
      `https://api.paystack.co/transaction?status=success&perPage=100&page=${page}&from=${encodeURIComponent(since)}`,
      { headers: { Authorization: `Bearer ${secret}` }, cache: 'no-store' }
    );
    if (!res.ok) throw new Error(`Paystack list returned ${res.status}`);
    const body = (await res.json()) as { data?: PaystackTx[] };
    const rows = body.data || [];
    txs.push(...rows);
    if (rows.length < 100) break;
  }

  const counts: Record<string, number> = {};
  const details: {
    order_id: string;
    channel?: string;
    paid_at?: string | null;
    amount_naira: number;
    email: string;
    reference_tail: string;
    outcome: Outcome;
  }[] = [];
  const record = (tx: PaystackTx, orderId: string, outcome: Outcome) => {
    counts[outcome] = (counts[outcome] || 0) + 1;
    // Only noteworthy rows are listed; already-paid ones are just counted.
    if (outcome !== 'already_paid') {
      details.push({
        order_id: orderId,
        channel: tx.channel,
        paid_at: tx.paid_at,
        amount_naira: tx.amount / 100,
        email: maskEmail(tx.customer?.email),
        reference_tail: tx.reference.slice(-6),
        outcome,
      });
    }
  };

  let skippedNoOrderId = 0;
  for (const tx of txs) {
    let metadata: unknown = tx.metadata;
    if (typeof metadata === 'string') {
      try {
        metadata = JSON.parse(metadata);
      } catch {
        metadata = null;
      }
    }
    const orderId = extractOrderIdFromMetadata(metadata);
    if (!orderId) {
      skippedNoOrderId++;
      continue;
    }
    if (allowlist && !allowlist.has(orderId)) continue;
    try {
      const { data: order, error } = await supabaseAdmin
        .from('orders')
        .select('total_amount, status')
        .eq('id', orderId)
        .maybeSingle();
      if (error) throw error;
      if (!order) {
        record(tx, orderId, 'order_not_found');
        continue;
      }
      if (order.status === 'paid') {
        record(tx, orderId, 'already_paid');
        continue;
      }
      if (order.status !== 'pending') {
        record(tx, orderId, 'not_pending');
        continue;
      }
      const amountOk = tx.amount === Math.round(order.total_amount * 100) && tx.currency === 'NGN';
      if (dryRun) {
        record(tx, orderId, amountOk ? 'would_confirm' : 'would_skip_amount_mismatch');
        continue;
      }
      const result = await confirmOrderPaid({
        orderId,
        reference: tx.reference,
        amountKobo: tx.amount,
        currency: tx.currency,
      });
      if (result.status === 400) record(tx, orderId, 'amount_mismatch');
      else if (result.status >= 400) record(tx, orderId, 'confirm_failed');
      else record(tx, orderId, 'confirmed');
    } catch (error) {
      Sentry.captureException(error, { extra: { order_id: orderId } });
      record(tx, orderId, 'confirm_failed');
    }
  }

  if (counts.confirm_failed || counts.amount_mismatch) {
    console.error('Payment reconcile: some orders could not be confirmed', counts);
  }
  // Daily report: any successful payment whose order was not already paid is a
  // mismatch the webhook/browser missed. Emails the alert recipients only when
  // there is something to report (never on "all matched"); never emails customers.
  if (!dryRun && details.length > 0) {
    const rows = details
      .map(
        (d) =>
          `<li>Order #${escapeHtml(d.order_id)} (${escapeHtml(d.channel || 'unknown')}, paid ${escapeHtml(d.paid_at || '')}): <strong>${escapeHtml(d.outcome)}</strong></li>`
      )
      .join('');
    await sendAlertEmail(
      `Hungry Nomad reconciliation: ${details.length} paid order(s) were not marked paid`,
      `<p>Paystack payments in the last ${hours} hours whose orders were not already marked paid:</p><ul>${rows}</ul><p>"confirmed" means the reconcile job fixed it and sent the customer's confirmation. Anything else needs a look in the admin.</p>`
    );
  }

  return NextResponse.json({
    dry_run: dryRun,
    window_hours: hours,
    allowlist: allowlist ? [...allowlist] : null,
    paystack_successful_transactions: txs.length,
    skipped_no_order_id: skippedNoOrderId,
    counts,
    details,
  });
}
