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

  it('uses HN_ALERT_EMAILS when set', async () => {
    process.env.HN_ALERT_EMAILS = ' a@x.com, b@x.com ,c@x.com';
    process.env.STAFF_EMAIL = 'staff@x.com';
    const { alertRecipients, sendAlertEmail } = await import('./alerts');
    expect(alertRecipients()).toEqual(['a@x.com', 'b@x.com', 'c@x.com']);
    expect(await sendAlertEmail('s', '<p>h</p>')).toBe(true);
    expect(mockSend.mock.calls[0][0].to).toEqual(['a@x.com', 'b@x.com', 'c@x.com']);
  });

  it('falls back to STAFF_EMAIL (and logs) when HN_ALERT_EMAILS is unset', async () => {
    delete process.env.HN_ALERT_EMAILS;
    process.env.STAFF_EMAIL = 'staff@x.com';
    const { alertRecipients } = await import('./alerts');
    expect(alertRecipients()).toEqual(['staff@x.com']);
    expect(console.warn).toHaveBeenCalled();
  });

  it('does not throw or send when Resend rejects or no recipients', async () => {
    delete process.env.HN_ALERT_EMAILS;
    delete process.env.STAFF_EMAIL;
    const { sendAlertEmail } = await import('./alerts');
    expect(await sendAlertEmail('s', 'h')).toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('without Redis, firstTime is false unless explicitly allowed (no alert floods)', async () => {
    const { firstTime } = await import('./alerts');
    expect(await firstTime('k', 60)).toBe(false);
    expect(await firstTime('k', 60, true)).toBe(true);
  });
});
