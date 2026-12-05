import { NextRequest, NextResponse } from 'next/server';
import { requireCronSecret } from '@/lib/cronAuth';
import { notifyJobFailure } from '@/lib/alerts';
import { auditPaymentsVsEmails, confirmationEmailsForOrders } from '@/lib/paymentEmailAudit';
import { checkEmailHealth, notifyStaffOfEmailProblems, recentSendDiagnostics } from '@/lib/emailHealth';

export const dynamic = 'force-dynamic';

// Daily Vercel Cron (vercel.json) and manual health probe. Verifies the Resend
// key works (GET /domains) and the sender domain is verified, emails staff on
// failure, and includes a daily digest of orders whose confirmation email
// failed. Requires `Authorization: Bearer $CRON_SECRET`. Returns no secrets.
export async function GET(request: NextRequest) {
  const denied = requireCronSecret(request);
  if (denied) return denied;
  try {
    return await run(request);
  } catch (error) {
    await notifyJobFailure('email-health', error);
    return NextResponse.json({ error: 'email health job failed' }, { status: 500 });
  }
}

async function run(request: NextRequest): Promise<NextResponse> {

  // Read-only diagnostic: /api/health/email?audit=2026-11-07 compares successful
  // Paystack payments since that date with confirmation emails in Resend.
  const auditOrders = request.nextUrl.searchParams.get('audit_orders');
  if (auditOrders) {
    const ids = auditOrders.split(',').map((x) => x.trim()).filter((x) => /^\d+$/.test(x)).slice(0, 50);
    return NextResponse.json(await confirmationEmailsForOrders(ids), { headers: { 'Cache-Control': 'no-store' } });
  }
  const audit = request.nextUrl.searchParams.get('audit');
  if (audit) {
    const since = new Date(audit);
    if (Number.isNaN(since.getTime())) return NextResponse.json({ error: 'Invalid audit date' }, { status: 400 });
    return NextResponse.json(await auditPaymentsVsEmails(since.toISOString(), request.nextUrl.searchParams.get('include_refs') === '1'), { headers: { 'Cache-Control': 'no-store' } });
  }

  const { health, failures } = await checkEmailHealth();
  const notified = await notifyStaffOfEmailProblems(health, failures);
  const recent_sends = await recentSendDiagnostics();
  return NextResponse.json(
    { ...health, recent_sends, staff_notified: notified.sent },
    { status: health.ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } }
  );
}
