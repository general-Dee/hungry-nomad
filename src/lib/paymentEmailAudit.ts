import { getResendClient } from '@/lib/email';
import { extractOrderIdFromMetadata } from '@/lib/paystackPayment';

// READ-ONLY diagnostic. Compares successful Paystack transactions with the
// customer confirmation emails Resend has on record, to show which paid orders
// never got an email. Only GETs Paystack/Resend lists; changes no order, payment
// or email behaviour; touches no database. Output is masked (no full emails).

function mask(email: string | undefined): string {
  if (!email || !email.includes('@')) return '';
  const [local, domain] = email.split('@');
  return `${local.slice(0, 2)}***@${domain}`;
}

interface PaystackTx {
  id: number;
  reference: string;
  amount: number;
  currency: string;
  paid_at?: string | null;
  channel?: string;
  customer?: { email?: string };
  metadata?: unknown;
}

export async function auditPaymentsVsEmails(sinceIso: string, includeRefs = false) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) return { error: 'PAYSTACK_SECRET_KEY not set' };

  // 1) Successful Paystack transactions since `sinceIso`
  const txs: PaystackTx[] = [];
  let paystackError: string | undefined;
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(
      `https://api.paystack.co/transaction?status=success&perPage=100&page=${page}&from=${encodeURIComponent(sinceIso)}`,
      { headers: { Authorization: `Bearer ${secret}` }, cache: 'no-store' }
    );
    if (!res.ok) {
      paystackError = `Paystack list returned ${res.status}`;
      break;
    }
    const body = (await res.json()) as { data?: PaystackTx[] };
    const rows = body.data || [];
    txs.push(...rows);
    if (rows.length < 100) break;
  }

  // 2) Confirmation emails Resend has recorded (all pages, newest first)
  const resend = getResendClient();
  const confirmedIds = new Map<string, { event: string; at: string }>();
  const confirmedByEmail = new Set<string>();
  let resendError: string | undefined;
  let confirmationEmails = 0;
  if (!resend) {
    resendError = 'RESEND_API_KEY not set';
  } else {
    let after: string | undefined;
    for (let page = 0; page < 15; page++) {
      const { data, error } = await resend.emails.list(after ? { limit: 100, after } : { limit: 100 });
      if (error || !data) {
        resendError = error ? `${error.name}: ${error.message}` : 'no data';
        break;
      }
      for (const e of data.data) {
        const subject = e.subject || '';
        if (!subject.startsWith('Order Confirmed')) continue;
        confirmationEmails++;
        const id = /#(\d+)/.exec(subject)?.[1];
        const to = Array.isArray(e.to) ? e.to[0] : (e.to as unknown as string);
        if (id) confirmedIds.set(id, { event: e.last_event || 'unknown', at: e.created_at });
        if (to) confirmedByEmail.add(String(to).toLowerCase());
      }
      if (!data.has_more || data.data.length === 0) break;
      after = data.data[data.data.length - 1].id;
    }
  }

  // 3) Compare
  const perDay: Record<string, { paid: number; confirmed: number }> = {};
  const missing: Record<string, unknown>[] = [];
  const perChannel: Record<string, { paid: number; confirmed: number; email_delay_seconds: number[] }> = {};
  let noOrderId = 0;
  const seenOrders = new Set<string>();
  for (const tx of txs) {
    const day = (tx.paid_at || '').slice(0, 10);
    perDay[day] ||= { paid: 0, confirmed: 0 };
    perDay[day].paid++;
    const orderId = extractOrderIdFromMetadata(typeof tx.metadata === 'string' ? safeParse(tx.metadata) : tx.metadata);
    if (!orderId) noOrderId++;
    // Strict: matched by order id only (a repeat customer's earlier email must not count).
    const confirmed = !!orderId && confirmedIds.has(orderId);
    void confirmedByEmail;
    if (orderId) seenOrders.add(orderId);
    const ch = (perChannel[tx.channel || 'unknown'] ||= { paid: 0, confirmed: 0, email_delay_seconds: [] });
    ch.paid++;
    if (confirmed) {
      ch.confirmed++;
      const sent = orderId ? confirmedIds.get(orderId)?.at : undefined;
      if (sent && tx.paid_at) {
        const delta = Math.round((new Date(sent.replace(' ', 'T').replace(/\+00$/, 'Z')).getTime() - new Date(tx.paid_at).getTime()) / 1000);
        if (Number.isFinite(delta) && ch.email_delay_seconds.length < 40) ch.email_delay_seconds.push(delta);
      }
    }
    if (confirmed) perDay[day].confirmed++;
    else {
      missing.push({
        order_id: orderId,
        paid_at: tx.paid_at,
        amount_naira: tx.amount / 100,
        currency: tx.currency,
        channel: tx.channel,
        email: mask(tx.customer?.email),
        reference_tail: tx.reference.slice(-5),
        // Full reference only on explicit request, for the operator to probe the public order route.
        ...(includeRefs ? { reference: tx.reference } : {}),
      });
    }
  }
  const orphanConfirmations = [...confirmedIds.keys()].filter((id) => !seenOrders.has(id)).length;

  return {
    since: sinceIso,
    paystack_successful_transactions: txs.length,
    paystack_transactions_without_order_id_metadata: noOrderId,
    confirmation_emails_in_resend: confirmationEmails,
    paid_transactions_without_confirmation: missing.length,
    confirmations_without_matching_paystack_tx_in_window: orphanConfirmations,
    per_day: perDay,
    per_channel: perChannel,
    missing,
    paystack_error: paystackError,
    resend_error: resendError,
  };
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// READ-ONLY: Resend's record of the confirmation email(s) for specific orders
// (id, status, time; recipient masked).
export async function confirmationEmailsForOrders(orderIds: string[]) {
  const resend = getResendClient();
  if (!resend) return { error: 'RESEND_API_KEY not set' };
  const wanted = new Set(orderIds);
  const found: { order_id: string; resend_id: string; last_event: string; created_at: string; to: string }[] = [];
  let after: string | undefined;
  for (let page = 0; page < 15; page++) {
    const { data, error } = await resend.emails.list(after ? { limit: 100, after } : { limit: 100 });
    if (error || !data) return { error: error ? `${error.name}: ${error.message}` : 'no data', found };
    for (const e of data.data) {
      const subject = e.subject || '';
      if (!subject.startsWith('Order Confirmed')) continue;
      const id = /#(\d+)/.exec(subject)?.[1];
      if (!id || !wanted.has(id)) continue;
      const to = Array.isArray(e.to) ? e.to[0] : (e.to as unknown as string);
      found.push({ order_id: id, resend_id: e.id, last_event: e.last_event || 'unknown', created_at: e.created_at, to: mask(String(to || '')) });
    }
    if (!data.has_more || data.data.length === 0) break;
    after = data.data[data.data.length - 1].id;
  }
  return { found };
}
