import { NextRequest, NextResponse } from 'next/server';
import { requireCronSecret } from '@/lib/cronAuth';
import { escapeHtml } from '@/lib/email';
import { firstTime, notifyJobFailure, sendAlertEmail } from '@/lib/alerts';
import { findStuckPayments } from '@/lib/paystackStuck';
import { recentWebhookErrors } from '@/lib/webhookErrors';

export const dynamic = 'force-dynamic';

// Called every 15 minutes by a GitHub Actions schedule (Vercel Hobby crons are
// daily only). READ-ONLY apart from alert emails and Redis dedupe keys:
//  1. successful Paystack payments older than 15 minutes whose order is not
//     paid (the webhook failed or is delayed, and the browser did not confirm);
//     one alert per Paystack reference.
//  2. Paystack webhook handler errors recorded by the webhook route; one alert
//     per error kind per hour.
// The daily reconcile job (and the next webhook retry) fixes the orders; this
// only tells staff. No customer is emailed.
export async function GET(request: NextRequest) {
  const denied = requireCronSecret(request);
  if (denied) return denied;

  try {
    const { stuck, transactionsChecked } = await findStuckPayments(24, 15);

    const fresh = [];
    for (const s of stuck) {
      if (await firstTime(`stuck:${s.reference}`, 7 * 24 * 3600)) fresh.push(s);
    }
    if (fresh.length) {
      const rows = fresh
        .map(
          (s) =>
            `<li>Order #${escapeHtml(s.order_id)}: ₦${s.amount_naira.toLocaleString()} paid ${s.minutes_ago} min ago via ${escapeHtml(s.channel || 'unknown')}, order status <strong>${escapeHtml(s.order_status)}</strong> (ref ending ${escapeHtml(s.reference.slice(-5))})</li>`
        )
        .join('');
      await sendAlertEmail(
        `Hungry Nomad: ${fresh.length} paid order(s) not confirmed after 15+ minutes`,
        `<p>These payments succeeded on Paystack but the orders are not marked paid. The Paystack webhook did not confirm them and the customer's browser did not either.</p><ul>${rows}</ul><p>The daily reconcile job (about 07:30 Lagos) will confirm them if they are still pending and the amount matches. Check the Paystack dashboard webhook log if this keeps happening.</p>`
      );
    }

    const errors = await recentWebhookErrors();
    const cutoff = Date.now() - 2 * 3600 * 1000;
    const byKind = new Map<string, number>();
    for (const e of errors) {
      if (new Date(e.at).getTime() >= cutoff) byKind.set(e.kind, (byKind.get(e.kind) || 0) + 1);
    }
    let errorAlerts = 0;
    for (const [kind, count] of byKind) {
      if (await firstTime(`webhook-error:${kind}`, 3600)) {
        errorAlerts++;
        await sendAlertEmail(
          `Hungry Nomad: Paystack webhook errors (${kind})`,
          `<p>The Paystack webhook handler recorded <strong>${count}</strong> "${escapeHtml(kind)}" error(s) in the last 2 hours.</p><p>Check the Vercel logs for /api/paystack-webhook and the Paystack dashboard webhook log.</p>`
        );
      }
    }

    return NextResponse.json({
      transactions_checked: transactionsChecked,
      stuck_now: stuck.length,
      new_stuck_alerted: fresh.length,
      webhook_error_kinds: byKind.size,
      webhook_error_alerts: errorAlerts,
    });
  } catch (error) {
    await notifyJobFailure('webhook-watch', error);
    return NextResponse.json({ error: 'webhook-watch failed' }, { status: 500 });
  }
}
