import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';

// Bearer-token check against CRON_SECRET. Vercel Cron sends
// `Authorization: Bearer $CRON_SECRET` automatically when the variable is set;
// the staff email endpoints reuse the same secret. Returns a NextResponse to
// send back when the request must be rejected, or null when it is authorised.
export function requireCronSecret(request: NextRequest): NextResponse | null {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: 'CRON_SECRET is not configured' }, { status: 503 });
  }
  const header = request.headers.get('authorization') || '';
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(header);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return null;
}
