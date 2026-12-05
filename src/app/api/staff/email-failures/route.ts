import { NextRequest, NextResponse } from 'next/server';
import { requireCronSecret } from '@/lib/cronAuth';
import { listEmailFailures } from '@/lib/emailFailures';

export const dynamic = 'force-dynamic';

// Orders whose customer confirmation email failed. For the admin app's server
// to call with the shared secret; never exposed to the browser.
export async function GET(request: NextRequest) {
  const denied = requireCronSecret(request);
  if (denied) return denied;
  const failures = await listEmailFailures();
  return NextResponse.json({ failures }, { headers: { 'Cache-Control': 'no-store' } });
}
