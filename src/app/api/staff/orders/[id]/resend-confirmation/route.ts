import { NextRequest, NextResponse } from 'next/server';
import { requireCronSecret } from '@/lib/cronAuth';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { getProductName } from '@/lib/orderItems';
import { sendOrderConfirmationEmail } from '@/lib/email';

export const dynamic = 'force-dynamic';

// Manual resend of the customer confirmation for a paid order (staff action,
// called by the admin app's server with the shared secret). Uses the app's
// normal read path; writes nothing to the database.
export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
  const denied = requireCronSecret(request);
  if (denied) return denied;

  const orderId = Number(params.id);
  if (!Number.isInteger(orderId) || orderId <= 0) {
    return NextResponse.json({ error: 'Invalid order id' }, { status: 400 });
  }

  const { data: order, error } = await supabaseAdmin
    .from('orders')
    .select('id, customer_name, customer_email, customer_phone, customer_address, delivery_lga, total_amount, status')
    .eq('id', orderId)
    .single();
  if (error || !order) return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  if (order.status !== 'paid' && order.status !== 'delivered') {
    return NextResponse.json({ error: 'Only paid orders get a confirmation email' }, { status: 409 });
  }

  const { data: items } = await supabaseAdmin
    .from('order_items')
    .select('product_id, quantity, price_at_time, products ( name )')
    .eq('order_id', orderId);
  const emailItems = ((items as any[]) || []).map((item) => ({
    product_name: getProductName(item),
    quantity: item.quantity,
    price_at_time: item.price_at_time,
  }));

  const result = await sendOrderConfirmationEmail(order, emailItems, { manual: true });
  if (!result.ok) {
    return NextResponse.json({ success: false, error: result.error }, { status: 502 });
  }
  return NextResponse.json({ success: true, email_id: result.emailId });
}
