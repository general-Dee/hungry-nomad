import { NextRequest, NextResponse } from 'next/server';
import { requireCronSecret } from '@/lib/cronAuth';
import { checkEmailHealth, notifyStaffOfEmailProblems, recentSendDiagnostics } from '@/lib/emailHealth';

export const dynamic = 'force-dynamic';

// Daily Vercel Cron (vercel.json) and manual health probe. Verifies the Resend
// key works (GET /domains) and the sender domain is verified, emails staff on
// failure, and includes a daily digest of orders whose confirmation email
// failed. Requires `Authorization: Bearer $CRON_SECRET`. Returns no secrets.
export async function GET(request: NextRequest) {
  const denied = requireCronSecret(request);
  if (denied) return denied;

  const { health, failures } = await checkEmailHealth();
  const notified = await notifyStaffOfEmailProblems(health, failures);
  const recent_sends = await recentSendDiagnostics();
  return NextResponse.json(
    { ...health, recent_sends, staff_notified: notified.sent },
    { status: health.ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } }
  );
}
