import * as Sentry from '@sentry/nextjs';
import { FROM_EMAIL, escapeHtml, getResendClient } from '@/lib/email';
import { alertRecipients } from '@/lib/alerts';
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
  recent_sends?: RecentSends;
}

export interface RecentSends {
  api_log_status_counts: Record<string, number>; // POST /emails by HTTP status, latest page
  recent_api_failures: { at: string; status: number; error: string }[];
  last_event_counts: Record<string, number>; // delivered / bounced / ... for latest emails
  order_confirmations?: {
    count: number;
    oldest?: string;
    newest?: string;
    by_event: Record<string, number>;
    not_delivered: { at: string; event: string; to_domain: string }[];
  };
  // Order ids that got a staff alert email but no customer confirmation in the
  // latest page of Resend emails (ids only). Helps tell "never sent" from "sent
  // but not seen by the customer".
  staff_alerts_without_confirmation?: { staff_alert_count: number; order_ids: string[] };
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

// Read-only look at Resend's own records of recent sends: POST /emails API
// calls by HTTP status (so rejected sends and their reasons are visible even
// though nothing is stored in our DB) and the latest delivery events. Never
// returns recipients or message bodies; errors are swallowed (diagnostics only).
export async function recentSendDiagnostics(): Promise<RecentSends | undefined> {
  const resend = getResendClient();
  if (!resend) return undefined;
  const out: RecentSends = { api_log_status_counts: {}, recent_api_failures: [], last_event_counts: {} };
  try {
    const logs = await resend.logs.list({ limit: 100 });
    const sends = (logs.data?.data || []).filter((l) => l.method === 'POST' && l.endpoint === '/emails');
    for (const l of sends) {
      out.api_log_status_counts[l.response_status] = (out.api_log_status_counts[l.response_status] || 0) + 1;
    }
    for (const l of sends.filter((x) => x.response_status >= 400).slice(0, 5)) {
      let error = '';
      try {
        const full = await resend.logs.get(l.id);
        const body = full.data?.response_body as { name?: string; message?: string } | undefined;
        error = [body?.name, body?.message].filter(Boolean).join(': ').slice(0, 300);
      } catch {
        /* ignore */
      }
      out.recent_api_failures.push({ at: l.created_at, status: l.response_status, error });
    }
  } catch {
    /* diagnostics only */
  }
  try {
    const emails = await resend.emails.list({ limit: 100 });
    const conf = { count: 0, oldest: undefined as string | undefined, newest: undefined as string | undefined, by_event: {} as Record<string, number>, not_delivered: [] as { at: string; event: string; to_domain: string }[] };
    for (const e of emails.data?.data || []) {
      const ev = e.last_event || 'unknown';
      out.last_event_counts[ev] = (out.last_event_counts[ev] || 0) + 1;
      if ((e.subject || '').startsWith('Order Confirmed')) {
        conf.count++;
        conf.by_event[ev] = (conf.by_event[ev] || 0) + 1;
        if (!conf.newest || e.created_at > conf.newest) conf.newest = e.created_at;
        if (!conf.oldest || e.created_at < conf.oldest) conf.oldest = e.created_at;
        if (ev !== 'delivered' && conf.not_delivered.length < 10) {
          const to = Array.isArray(e.to) ? e.to[0] : (e.to as unknown as string) || '';
          conf.not_delivered.push({ at: e.created_at, event: ev, to_domain: String(to).split('@')[1] || '' });
        }
      }
    }
    out.order_confirmations = conf;
    const idOf = (subject: string) => /#(\d+)/.exec(subject)?.[1];
    const confirmed = new Set<string>();
    const alerted = new Set<string>();
    for (const e of emails.data?.data || []) {
      const subject = e.subject || '';
      const id = idOf(subject);
      if (!id) continue;
      if (subject.startsWith('Order Confirmed')) confirmed.add(id);
      else if (subject.startsWith('New Paid Order') || subject.toLowerCase().startsWith('new order')) alerted.add(id);
    }
    out.staff_alerts_without_confirmation = {
      staff_alert_count: alerted.size,
      order_ids: Array.from(alerted).filter((id) => !confirmed.has(id)).slice(0, 50),
    };
  } catch {
    /* diagnostics only */
  }
  return out;
}

// Emails the alert list (HN_ALERT_EMAILS only) when the check fails or confirmations are stuck. If Resend
// itself is the problem this may fail too; that is logged and sent to Sentry.
export async function notifyStaffOfEmailProblems(health: EmailHealth, failures: EmailFailure[]) {
  if (health.ok && failures.length === 0) return { sent: false };
  const message = `Email health: ${health.problems.join(' | ') || 'ok'}; ${failures.length} order(s) with a failed confirmation email`;
  console.error(message);
  if (!health.ok) Sentry.captureMessage(message, 'error');

  const resend = getResendClient();
  const recipients = alertRecipients();
  if (!resend || recipients.length === 0) return { sent: false };
  const rows = failures
    .map((f) => `<li>Order #${f.order_id} (${escapeHtml(f.email_hint || 'no address')}): ${escapeHtml(f.reason)} <em>[${f.failed_at}]</em></li>`)
    .join('');
  try {
    const { error } = await resend.emails.send({
      from: `Hungry Nomad Orders <${FROM_EMAIL}>`,
      to: recipients,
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
