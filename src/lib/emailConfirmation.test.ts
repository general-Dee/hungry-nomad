import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockSend, mockRecord, mockClear, mockCapture } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockRecord: vi.fn().mockResolvedValue(undefined),
  mockClear: vi.fn().mockResolvedValue(undefined),
  mockCapture: vi.fn(),
}));

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: mockSend };
  },
}));
vi.mock('@sentry/nextjs', () => ({ captureException: mockCapture, captureMessage: vi.fn() }));
vi.mock('@/lib/emailFailures', () => ({
  recordEmailFailure: (...a: unknown[]) => mockRecord(...a),
  clearEmailFailure: (...a: unknown[]) => mockClear(...a),
  listEmailFailures: vi.fn().mockResolvedValue([]),
}));

const order = {
  id: 7,
  customer_name: 'Ada',
  customer_email: 'ada@example.com',
  customer_phone: '0800',
  customer_address: '1 Main St',
  delivery_lga: 'Kaduna North',
  total_amount: 5000,
};
const items = [{ product_name: 'Jollof', quantity: 1, price_at_time: 5000 }];
const ENV = process.env;

describe('sendOrderConfirmationEmail', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    mockSend.mockReset();
    mockRecord.mockReset().mockResolvedValue(undefined);
    mockClear.mockReset().mockResolvedValue(undefined);
    mockCapture.mockClear();
    process.env = { ...ENV, RESEND_API_KEY: 'k', ORDER_EMAIL_FROM: 'orders@hungrynomad.menu' };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = ENV;
  });

  it('sends once on success, clears any earlier failure flag', async () => {
    mockSend.mockResolvedValue({ data: { id: 'em_1' }, error: null });
    const { sendOrderConfirmationEmail } = await import('./email');
    const res = await sendOrderConfirmationEmail(order, items);
    expect(res).toEqual({ ok: true, emailId: 'em_1' });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].from).toBe('Hungry Nomad <orders@hungrynomad.menu>');
    expect(mockSend.mock.calls[0][1]).toEqual({ idempotencyKey: 'order-confirmation/7' });
    expect(mockClear).toHaveBeenCalledWith(7);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('retries once when Resend returns an error, and succeeds on the retry', async () => {
    mockSend
      .mockResolvedValueOnce({ data: null, error: { name: 'application_error', message: 'boom', statusCode: 500 } })
      .mockResolvedValueOnce({ data: { id: 'em_2' }, error: null });
    const { sendOrderConfirmationEmail } = await import('./email');
    const p = sendOrderConfirmationEmail(order, items);
    await vi.runAllTimersAsync();
    expect(await p).toEqual({ ok: true, emailId: 'em_2' });
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('flags the order, logs and reports to Sentry when both attempts return an error (not thrown)', async () => {
    mockSend.mockResolvedValue({ data: null, error: { name: 'validation_error', message: 'domain not verified', statusCode: 403 } });
    const { sendOrderConfirmationEmail } = await import('./email');
    const p = sendOrderConfirmationEmail(order, items);
    await vi.runAllTimersAsync();
    const res = await p;
    expect(res.ok).toBe(false);
    expect(res.error).toContain('domain not verified');
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockRecord).toHaveBeenCalledWith(order, expect.stringContaining('403'));
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalled();
  });

  it('treats a thrown error the same way', async () => {
    mockSend.mockRejectedValue(new Error('network down'));
    const { sendOrderConfirmationEmail } = await import('./email');
    const p = sendOrderConfirmationEmail(order, items);
    await vi.runAllTimersAsync();
    expect((await p).ok).toBe(false);
    expect(mockRecord).toHaveBeenCalled();
  });

  it('flags the order and logs an error when RESEND_API_KEY is missing', async () => {
    delete process.env.RESEND_API_KEY;
    const { sendOrderConfirmationEmail } = await import('./email');
    const res = await sendOrderConfirmationEmail(order, items);
    expect(res.ok).toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockRecord).toHaveBeenCalledWith(order, 'RESEND_API_KEY not set');
    expect(console.error).toHaveBeenCalled();
  });

  it('uses a distinct idempotency key for a manual resend', async () => {
    mockSend.mockResolvedValue({ data: { id: 'em_3' }, error: null });
    const { sendOrderConfirmationEmail } = await import('./email');
    await sendOrderConfirmationEmail(order, items, { manual: true });
    expect(mockSend.mock.calls[0][1].idempotencyKey).toMatch(/^order-confirmation\/7\/manual-/);
  });
});
