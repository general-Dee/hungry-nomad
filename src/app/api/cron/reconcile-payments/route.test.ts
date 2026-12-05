import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const { mockConfirm, mockMaybeSingle } = vi.hoisted(() => ({
  mockConfirm: vi.fn(),
  mockMaybeSingle: vi.fn(),
}));

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/paystackPayment', async () => {
  const actual = await vi.importActual<typeof import('@/lib/paystackPayment')>('@/lib/paystackPayment');
  return { ...actual, confirmOrderPaid: (...a: unknown[]) => mockConfirm(...a) };
});
vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => mockMaybeSingle() }) }) }),
  },
}));

import { GET } from './route';

const tx = (orderId: number, amount = 500000) => ({
  reference: `ref${orderId}`,
  amount,
  currency: 'NGN',
  channel: 'bank_transfer',
  paid_at: '2026-12-05T10:00:00Z',
  metadata: { custom_fields: [{ variable_name: 'order_id', value: orderId }] },
});

const req = (qs = '') =>
  new NextRequest(`https://x.test/api/cron/reconcile-payments${qs}`, { headers: { authorization: 'Bearer s' } });

describe('reconcile-payments', () => {
  const ENV = process.env;
  beforeEach(() => {
    process.env = { ...ENV, CRON_SECRET: 's', PAYSTACK_SECRET_KEY: 'pk' };
    mockConfirm.mockReset().mockResolvedValue(NextResponse.json({ success: true }));
    mockMaybeSingle.mockReset();
  });
  afterEach(() => {
    process.env = ENV;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const stubPaystack = (rows: unknown[]) =>
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: rows }), { status: 200 })));

  it('requires the secret', async () => {
    const res = await GET(new NextRequest('https://x.test/api/cron/reconcile-payments'));
    expect(res.status).toBe(401);
  });

  it('confirms a pending order looked up by metadata order id (amount matches), skips paid/failed', async () => {
    stubPaystack([tx(1), tx(2), tx(3)]);
    mockMaybeSingle
      .mockResolvedValueOnce({ data: { total_amount: 5000, status: 'pending' }, error: null })
      .mockResolvedValueOnce({ data: { total_amount: 5000, status: 'paid' }, error: null })
      .mockResolvedValueOnce({ data: { total_amount: 5000, status: 'failed' }, error: null });
    const body = await (await GET(req())).json();
    expect(mockConfirm).toHaveBeenCalledTimes(1);
    expect(mockConfirm).toHaveBeenCalledWith({ orderId: '1', reference: 'ref1', amountKobo: 500000, currency: 'NGN' });
    expect(body.counts).toEqual({ confirmed: 1, already_paid: 1, not_pending: 1 });
  });

  it('reports an amount mismatch from confirmOrderPaid without confirming', async () => {
    stubPaystack([tx(4, 100)]);
    mockMaybeSingle.mockResolvedValue({ data: { total_amount: 5000, status: 'pending' }, error: null });
    mockConfirm.mockResolvedValue(NextResponse.json({ success: false }, { status: 400 }));
    const body = await (await GET(req())).json();
    expect(body.counts).toEqual({ amount_mismatch: 1 });
  });

  it('dry run never confirms and can look back further', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [tx(5), tx(6, 1)] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    mockMaybeSingle.mockResolvedValue({ data: { total_amount: 5000, status: 'pending' }, error: null });
    const body = await (await GET(req('?dry_run=1&hours=600'))).json();
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(body.window_hours).toBe(600);
    expect(body.counts).toEqual({ would_confirm: 1, would_skip_amount_mismatch: 1 });
  });

  it('a real run ignores ?hours and uses the fixed 72h window', async () => {
    stubPaystack([]);
    const body = await (await GET(req('?hours=600'))).json();
    expect(body.window_hours).toBe(72);
  });

  it('skips transactions without an order id', async () => {
    stubPaystack([{ reference: 'x', amount: 1, currency: 'NGN', metadata: {} }]);
    const body = await (await GET(req())).json();
    expect(body.skipped_no_order_id).toBe(1);
  });

  it('allowlist backfill: acts only on listed ids, honours a longer window, still pending-only', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [tx(7), tx(8), tx(9)] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    mockMaybeSingle
      .mockResolvedValueOnce({ data: { total_amount: 5000, status: 'pending' }, error: null }) // 7
      .mockResolvedValueOnce({ data: { total_amount: 5000, status: 'paid' }, error: null }); // 9 (8 never looked up)
    const body = await (await GET(req('?ids=7,9&hours=720'))).json();
    expect(body.window_hours).toBe(720);
    expect(body.allowlist).toEqual(['7', '9']);
    expect(mockConfirm).toHaveBeenCalledTimes(1);
    expect(mockConfirm).toHaveBeenCalledWith({ orderId: '7', reference: 'ref7', amountKobo: 500000, currency: 'NGN' });
    expect(body.counts).toEqual({ confirmed: 1, already_paid: 1 });
  });

  it('rejects a bad or oversized id list', async () => {
    stubPaystack([]);
    expect((await GET(req('?ids=abc'))).status).toBe(400);
    const many = Array.from({ length: 21 }, (_, n) => n + 1).join(',');
    expect((await GET(req(`?ids=${many}`))).status).toBe(400);
  });
});
