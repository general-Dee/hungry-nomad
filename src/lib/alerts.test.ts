import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));
vi.mock('resend', () => ({ Resend: class { emails = { send: (...a: unknown[]) => mockSend(...a) }; } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/redisClient', () => ({ redis: null }));
vi.mock('@/lib/emailFailures', () => ({ recordEmailFailure: vi.fn(), clearEmailFailure: vi.fn(), listEmailFailures: vi.fn() }));

const ENV = process.env;

describe('alerts', () => {
  beforeEach(() => {
    vi.resetModules();
    mockSend.mockReset().mockResolvedValue({ data: { id: 'x' }, error: null });
    process.env = { ...ENV, RESEND_API_KEY: 'k', ORDER_EMAIL_FROM: 'orders@hungrynomad.menu' };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    process.env = ENV;
    vi.restoreAllMocks();
  });

  it('uses only HN_ALERT_EMAILS', async () => {
    process.env.HN_ALERT_EMAILS = ' a@x.com, b@x.com ';
    process.env.STAFF_EMAIL = 'staff@x.com';
    const { alertRecipients, sendAlertEmail } = await import('./alerts');
    expect(alertRecipients()).toEqual(['a@x.com', 'b@x.com']);
    expect(await sendAlertEmail('s', '<p>h</p>')).toBe(true);
    expect(mockSend.mock.calls[0][0].to).toEqual(['a@x.com', 'b@x.com']);
  });

  it('never falls back to STAFF_EMAIL: logs an error and sends nothing', async () => {
    delete process.env.HN_ALERT_EMAILS;
    process.env.STAFF_EMAIL = 'staff@x.com';
    const { alertRecipients, sendAlertEmail } = await import('./alerts');
    expect(alertRecipients()).toEqual([]);
    expect(await sendAlertEmail('s', 'h')).toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });

  it('without Redis, firstTime is false unless explicitly allowed (no alert floods)', async () => {
    const { firstTime } = await import('./alerts');
    expect(await firstTime('k', 60)).toBe(false);
    expect(await firstTime('k', 60, true)).toBe(true);
  });
});
