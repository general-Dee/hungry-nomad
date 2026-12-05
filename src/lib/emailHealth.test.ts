import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockSend, mockDomains, mockList, mockLogs, mockLogGet, mockEmailList } = vi.hoisted(() => ({
  mockLogs: vi.fn(),
  mockLogGet: vi.fn(),
  mockEmailList: vi.fn(),
  mockSend: vi.fn().mockResolvedValue({ data: { id: 'x' }, error: null }),
  mockDomains: vi.fn(),
  mockList: vi.fn().mockResolvedValue([]),
}));

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: (...a: unknown[]) => mockSend(...a), list: (...a: unknown[]) => mockEmailList(...a) };
    logs = { list: (...a: unknown[]) => mockLogs(...a), get: (...a: unknown[]) => mockLogGet(...a) };
    domains = { list: (...a: unknown[]) => mockDomains(...a) };
  },
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/emailFailures', () => ({
  recordEmailFailure: vi.fn(),
  clearEmailFailure: vi.fn(),
  listEmailFailures: (...a: unknown[]) => mockList(...a),
}));

const ENV = process.env;

describe('email health', () => {
  beforeEach(() => {
    vi.resetModules();
    mockSend.mockReset().mockResolvedValue({ data: { id: 'x' }, error: null });
    mockDomains.mockReset();
    mockList.mockResolvedValue([]);
    process.env = { ...ENV, RESEND_API_KEY: 'k', ORDER_EMAIL_FROM: 'orders@hungrynomad.menu', STAFF_EMAIL: 'kitchen@example.com', HN_ALERT_EMAILS: 'owner@example.com' };
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.env = ENV;
  });

  it('is ok when the key works and the domain is verified; sends nothing', async () => {
    mockDomains.mockResolvedValue({ data: { data: [{ name: 'hungrynomad.menu', status: 'verified' }] }, error: null });
    const { checkEmailHealth, notifyStaffOfEmailProblems } = await import('./emailHealth');
    const { health, failures } = await checkEmailHealth();
    expect(health.ok).toBe(true);
    expect(health.checks.sender_domain_verified).toBe(true);
    expect((await notifyStaffOfEmailProblems(health, failures)).sent).toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('fails and emails staff when the key is rejected', async () => {
    mockDomains.mockResolvedValue({ data: null, error: { name: 'invalid_api_key', message: 'API key is invalid', statusCode: 403 } });
    const { checkEmailHealth, notifyStaffOfEmailProblems } = await import('./emailHealth');
    const { health, failures } = await checkEmailHealth();
    expect(health.ok).toBe(false);
    expect(health.checks.api_key_works).toBe(false);
    await notifyStaffOfEmailProblems(health, failures);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].to).toEqual(['owner@example.com']);
  });

  it('fails when the sender domain is not verified', async () => {
    mockDomains.mockResolvedValue({ data: { data: [{ name: 'hungrynomad.menu', status: 'pending' }] }, error: null });
    const { checkEmailHealth } = await import('./emailHealth');
    const { health } = await checkEmailHealth();
    expect(health.ok).toBe(false);
    expect(health.checks.sender_domain_verified).toBe(false);
  });

  it('flags the resend.dev test sender', async () => {
    process.env.ORDER_EMAIL_FROM = 'onboarding@resend.dev';
    mockDomains.mockResolvedValue({ data: { data: [] }, error: null });
    const { checkEmailHealth } = await import('./emailHealth');
    const { health } = await checkEmailHealth();
    expect(health.ok).toBe(false);
    expect(health.checks.sender_is_resend_test_address).toBe(true);
  });

  it('emails staff a digest when confirmations failed even though health is ok', async () => {
    mockDomains.mockResolvedValue({ data: { data: [{ name: 'hungrynomad.menu', status: 'verified' }] }, error: null });
    mockList.mockResolvedValue([{ order_id: '9', reason: 'x', failed_at: '2026-12-05T10:00:00Z', email_hint: 'ad***@x.com' }]);
    const { checkEmailHealth, notifyStaffOfEmailProblems } = await import('./emailHealth');
    const { health, failures } = await checkEmailHealth();
    expect(health.failed_confirmations).toBe(1);
    expect((await notifyStaffOfEmailProblems(health, failures)).sent).toBe(true);
    expect(mockSend.mock.calls[0][0].html).toContain('Order #9');
  });

  it('summarises recent sends from Resend logs without recipients', async () => {
    mockLogs.mockResolvedValue({
      data: { data: [
        { id: 'l1', created_at: 't1', endpoint: '/emails', method: 'POST', response_status: 200 },
        { id: 'l2', created_at: 't2', endpoint: '/emails', method: 'POST', response_status: 403 },
        { id: 'l3', created_at: 't3', endpoint: '/domains', method: 'GET', response_status: 200 },
      ] },
      error: null,
    });
    mockLogGet.mockResolvedValue({ data: { response_body: { name: 'validation_error', message: 'domain not verified' } } });
    mockEmailList.mockResolvedValue({ data: { data: [{ last_event: 'delivered' }, { last_event: 'bounced' }] } });
    const { recentSendDiagnostics } = await import('./emailHealth');
    const r = await recentSendDiagnostics();
    expect(r?.api_log_status_counts).toEqual({ 200: 1, 403: 1 });
    expect(r?.recent_api_failures).toEqual([{ at: 't2', status: 403, error: 'validation_error: domain not verified' }]);
    expect(r?.last_event_counts).toEqual({ delivered: 1, bounced: 1 });
  });
});
