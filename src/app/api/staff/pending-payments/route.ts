import { NextRequest, NextResponse } from 'next/server';
import { requireCronSecret } from '@/lib/cronAuth';
import { findStuckPayments } from '@/lib/paystackStuck';

export const dynamic = 'force-dynamic';

// For the admin dashboard card (called by the admin app's server with the
// shared secret): successful Paystack payments in the last 7 days whose order
// is not marked paid. Read-only.
export async function GET(request: NextRequest) {
  const denied = requireCronSecret(request);
  if (denied) return denied;
  try {
    const { stuck } = await findStuckPayments(24 * 7, 0);
    return NextResponse.json(
      {
        paid_not_confirmed: stuck.length,
        orders: stuck.map((s) => ({
          order_id: s.order_id,
          amount_naira: s.amount_naira,
          channel: s.channel,
          paid_at: s.paid_at,
          minutes_ago: s.minutes_ago,
          order_status: s.order_status,
        })),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('pending-payments failed', error);
    return NextResponse.json({ error: 'Could not check Paystack' }, { status: 502 });
  }
}
