import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { deleteFromSheet, SheetDeleteBody, type SheetDeleteStore, type SheetOrder } from './logic.ts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

const createStore = (sb: ReturnType<typeof createClient>): SheetDeleteStore => ({
  async findOrder(orderNumber) {
    const { data, error } = await sb
      .from('orders')
      .select('id, order_number, paid_amount, payment_status')
      .eq('order_number', orderNumber)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return data as SheetOrder | null;
  },
  async deleteOrder(order) {
    // Same database path as admin deletion; source=sheet, so no Make webhook is sent.
    const { data, error } = await sb.rpc('delete_order', {
      p_order_id: order.id,
      p_source: 'sheet',
      p_actor_name: 'Google-таблиця (Make)',
    });
    if (error) throw new Error(error.message);
    const result = (data ?? {}) as Record<string, unknown>;
    if (result.already_deleted) return 'already_deleted';
    if (result.blocked) return 'blocked';
    if (result.deleted) return 'deleted';
    throw new Error('Не вдалося видалити рейс');
  },
});

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const secret = Deno.env.get('BOT_WEBHOOK_SECRET');
  if (!secret || req.headers.get('x-bot-secret') !== secret) {
    return json({ error: 'Unauthorized' }, 401);
  }

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json({ error: 'Невалідний JSON' }, 400);
  }
  const parsed = SheetDeleteBody.safeParse(raw);
  if (!parsed.success) {
    return json({ error: 'Невалідні поля', fields: parsed.error.flatten().fieldErrors }, 400);
  }

  try {
    const url = Deno.env.get('SUPABASE_URL');
    const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !key) return json({ error: 'Сервіс не налаштовано' }, 500);
    const result = await deleteFromSheet(createStore(createClient(url, key)), parsed.data);
    return json(result.body, result.status);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Внутрішня помилка' }, 500);
  }
});
