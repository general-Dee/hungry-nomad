import * as Sentry from '@sentry/nextjs';
import { FROM_EMAIL, STAFF_EMAILS, escapeHtml, getResendClient } from '@/lib/email';
import { listEmailFailures, type EmailFailure } from '@/lib/emailFailures';

export interface EmailHealth {
  ok: boolean;
  checked_at: string;
  sender: string; // address only, no secrets
  checks: {
    api_key_present: boolean;
    api_key_works: boolean | null; // null = could not tell (send-only key)
    sender_domain: string;
    sender_domain_verified: boolean | null;
    sender_is_resend_test_address: boolean;
  };
  problems: string[];
  failed_confirmations: number;
}

function senderDomain(address: string): string {
  return (address.split('@')[1] || '').toLowerCase();
}

// Read-only: lists the Resend account's domains to prove the key works and
// that the sender's domain is verified. Sends nothing.
export async function checkEmailHealth(): Promise<{ health: EmailHealth; failures: EmailFailure[] }> {
  const problems: string[] = [];
  const domain = senderDomain(FROM_EMAIL);
  const checks: EmailHealth['checks'] = {
    api_key_present: !!process.env.RESEND_API_KEY,
    api_key_works: null,
    sender_domain: domain,
    sender_domain_verified: null,
    sender_is_resend_test_address: domain === 'resend.dev',
  };

  if (checks.sender_is_resend_test_address) {
    problems.push('Sender is the Resend test address (resend.dev): it can only deliver to the Resend account owner. Set ORDER_EMAIL_FROM to an address on the verified domain.');
  }

  const resend = getResendClient();
  if (!resend) {
    problems.push('RESEND_API_KEY is not set.');
  } else {
    try {
      const { data, error } = await resend.domains.list();
      if (error) {
        if (error.name === 'restricted_api_key') {
          // Send-only keys cannot list domains; the key is not proven bad.
          problems.push('API key is send-only, so the domain could not be checked.');
        } else {
          checks.api_key_works = false;
          problems.push(`Resend rejected the API key: ${error.name}: ${error.message}`);
        }
      } else {
        checks.api_key_works = true;
        const match = (data?.data || []).find((d) => d.name.toLowerCase() === domain);
        if (!match) {
          checks.sender_domain_verified = false;
          problems.push(`Sender domain ${domain} is not in the Resend account.`);
        } else {
          checks.sender_domain_verified = match.status === 'verified';
          if (!checks.sender_domain_verified) {
            problems.push(`Sender domain ${domain} status is "${match.status}", not verified.`);
          }
        }
      }
    } catch (thrown) {
      checks.api_key_works = false;
      problems.push(`Could not reach Resend: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
    }
  }

  const failures = await listEmailFailures();
  return {
    health: {
      ok: problems.length === 0,
      checked_at: new Date().toISOString(),
      sender: FROM_EMAIL,
      checks,
      problems,
      failed_confirmations: failures.length,
    },
    failures,
  };
}

// Emails STAFF_EMAIL when the check fails or confirmations are stuck. If Resend
// itself is the problem this may fail too; that is logged and sent to Sentry.
export async function notifyStaffOfEmailProblems(health: EmailHealth, failures: EmailFailure[]) {
  if (health.ok && failures.length === 0) return { sent: false };
  const message = `Email health: ${health.problems.join(' | ') || 'ok'}; ${failures.length} order(s) with a failed confirmation email`;
  console.error(message);
  if (!health.ok) Sentry.captureMessage(message, 'error');

  const resend = getResendClient();
  if (!resend || STAFF_EMAILS.length === 0) return { sent: false };
  const rows = failures
    .map((f) => `<li>Order #${f.order_id} (${escapeHtml(f.email_hint || 'no address')}): ${escapeHtml(f.reason)} <em>[${f.failed_at}]</em></li>`)
    .join('');
  try {
    const { error } = await resend.emails.send({
      from: `Hungry Nomad Orders <${FROM_EMAIL}>`,
      to: STAFF_EMAILS,
      subject: health.ok
        ? `Hungry Nomad: ${failures.length} order confirmation email(s) failed`
        : 'Hungry Nomad: order email health check FAILED',
      html: `
        ${health.problems.length ? `<h3>Problems</h3><ul>${health.problems.map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ul>` : ''}
        ${failures.length ? `<h3>Orders whose confirmation email failed</h3><ul>${rows}</ul><p>Resend them from the admin Orders page.</p>` : ''}
      `,
    });
    if (error) {
      console.error('Could not email staff about email problems', error.name, error.message);
      return { sent: false };
    }
    return { sent: true };
  } catch (thrown) {
    console.error('Could not email staff about email problems', thrown);
    return { sent: false };
  }
}
