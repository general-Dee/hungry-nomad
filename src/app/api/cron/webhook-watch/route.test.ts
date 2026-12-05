import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const { mockStuck, mockFirstTime, mockSendAlert, mockNotifyFail, mockErrors } = vi.hoisted(() => ({
  mockStuck: vi.fn(),
  mockFirstTime: vi.fn(),
  mockSendAlert: vi.fn().mockResolvedValue(true),
  mockNotifyFail: vi.fn(),
  mockErrors: vi.fn(),
}));

vi.mock('@/lib/paystackStuck', () => ({ findStuckPayments: (...a: unknown[]) => mockStuck(...a) }));
vi.mock('@/lib/alerts', () => ({
  firstTime: (...a: unknown[]) => mockFirstTime(...a),
  sendAlertEmail: (...a: unknown[]) => mockSendAlert(...a),
  notifyJobFailure: (...a: unknown[]) => mockNotifyFail(...a),
}));
vi.mock('@/lib/webhookErrors', () => ({ recentWebhookErrors: () => mockErrors() }));

import { GET } from './route';

const req = (auth = 'Bearer s') =>
  new NextRequest('https://x.test/api/cron/webhook-watch', { headers: { authorization: auth } });
const stuckRow = (ref: string) => ({
  order_id: '9',
  reference: ref,
  amount_naira: 5000,
  channel: 'bank_transfer',
  paid_at: '2026-12-05T10:00:00Z',
  minutes_ago: 30,
  order_status: 'pending',
});

describe('webhook-watch', () => {
  const ENV = process.env;
  beforeEach(() => {
    process.env = { ...ENV, CRON_SECRET: 's' };
    mockStuck.mockReset();
    mockFirstTime.mockReset().mockResolvedValue(true);
    mockSendAlert.mockClear();
    mockNotifyFail.mockClear();
    mockErrors.mockReset().mockResolvedValue([]);
  });
  afterEach(() => {
    process.env = ENV;
  });

  it('requires the secret', async () => {
    expect((await GET(req('Bearer nope'))).status).toBe(401);
  });

  it('looks for payments older than 15 minutes and sends one alert for new stuck references', async () => {
    mockStuck.mockResolvedValue({ transactionsChecked: 3, stuck: [stuckRow('refAAAAA'), stuckRow('refBBBBB')] });
    mockFirstTime.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const body = await (await GET(req())).json();
    expect(mockStuck).toHaveBeenCalledWith(24, 15);
    expect(body.new_stuck_alerted).toBe(1);
    expect(mockSendAlert).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when nothing is stuck', async () => {
    mockStuck.mockResolvedValue({ transactionsChecked: 3, stuck: [] });
    await GET(req());
    expect(mockSendAlert).not.toHaveBeenCalled();
  });

  it('alerts once per webhook error kind', async () => {
    mockStuck.mockResolvedValue({ transactionsChecked: 0, stuck: [] });
    const at = new Date().toISOString();
    mockErrors.mockResolvedValue([
      { kind: 'internal_error', at },
      { kind: 'internal_error', at },
    ]);
    const body = await (await GET(req())).json();
    expect(body.webhook_error_alerts).toBe(1);
    expect(mockSendAlert).toHaveBeenCalledTimes(1);
  });

  it('notifies a job failure and returns 500 when the check errors', async () => {
    mockStuck.mockRejectedValue(new Error('paystack down'));
    const res = await GET(req());
    expect(res.status).toBe(500);
    expect(mockNotifyFail).toHaveBeenCalledWith('webhook-watch', expect.any(Error));
  });
});
