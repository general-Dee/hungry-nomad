import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { extractOrderIdFromMetadata } from '@/lib/paystackPayment';

// READ-ONLY: successful Paystack payments whose order is NOT marked paid.
// Orders are looked up by the metadata order id through the app's normal
// server client (same reads the reconcile job does). Nothing is written.
export interface StuckPayment {
  order_id: string;
  reference: string;
  amount_naira: number;
  channel?: string;
  paid_at: string;
  minutes_ago: number;
  order_status: string; // 'pending', 'failed', ... or 'missing'
}

interface PaystackTx {
  reference: string;
  amount: number;
  paid_at?: string | null;
  channel?: string;
  metadata?: unknown;
}

export async function findStuckPayments(lookbackHours: number, minAgeMinutes: number) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) throw new Error('PAYSTACK_SECRET_KEY not set');
  const since = new Date(Date.now() - lookbackHours * 3600 * 1000).toISOString();
  const txs: PaystackTx[] = [];
  for (let page = 1; page <= 5; page++) {
    const res = await fetch(
      `https://api.paystack.co/transaction?status=success&perPage=100&page=${page}&from=${encodeURIComponent(since)}`,
      { headers: { Authorization: `Bearer ${secret}` }, cache: 'no-store' }
    );
    if (!res.ok) throw new Error(`Paystack list returned ${res.status}`);
    const rows = ((await res.json()) as { data?: PaystackTx[] }).data || [];
    txs.push(...rows);
    if (rows.length < 100) break;
  }

  const stuck: StuckPayment[] = [];
  for (const tx of txs) {
    if (!tx.paid_at) continue;
    const minutesAgo = Math.floor((Date.now() - new Date(tx.paid_at).getTime()) / 60000);
    if (minutesAgo < minAgeMinutes) continue;
    let metadata = tx.metadata;
    if (typeof metadata === 'string') {
      try {
        metadata = JSON.parse(metadata);
      } catch {
        metadata = null;
      }
    }
    const orderId = extractOrderIdFromMetadata(metadata);
    if (!orderId) continue;
    const { data: order, error } = await supabaseAdmin.from('orders').select('status').eq('id', orderId).maybeSingle();
    if (error) throw error;
    const status = order?.status ?? 'missing';
    if (status === 'paid' || status === 'delivered') continue;
    stuck.push({
      order_id: orderId,
      reference: tx.reference,
      amount_naira: tx.amount / 100,
      channel: tx.channel,
      paid_at: tx.paid_at,
      minutes_ago: minutesAgo,
      order_status: status,
    });
  }
  return { transactionsChecked: txs.length, stuck };
}
