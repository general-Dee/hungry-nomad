import { describe, it, expect, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { requireCronSecret } from './cronAuth';

const req = (auth?: string) =>
  new NextRequest('https://example.com/api/health/email', { headers: auth ? { authorization: auth } : {} });

describe('requireCronSecret', () => {
  afterEach(() => {
    delete process.env.CRON_SECRET;
  });
  it('503 when CRON_SECRET is not configured', () => {
    expect(requireCronSecret(req('Bearer x'))?.status).toBe(503);
  });
  it('401 on missing or wrong token', () => {
    process.env.CRON_SECRET = 'abc';
    expect(requireCronSecret(req())?.status).toBe(401);
    expect(requireCronSecret(req('Bearer abd'))?.status).toBe(401);
    expect(requireCronSecret(req('Bearer abcd'))?.status).toBe(401);
  });
  it('allows the right token', () => {
    process.env.CRON_SECRET = 'abc';
    expect(requireCronSecret(req('Bearer abc'))).toBeNull();
  });
});
