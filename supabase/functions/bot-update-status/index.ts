import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  BotBody,
  checkOverdue,
  enableDemurrage,
  listOrders,
  parseAdminChatIds,
  resolveActor,
  setOrderStatus,
  type Actor,
  type BotStore,
  type DriverRecord,
  type OrderRecord,
} from './logic.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...corsHeaders, 'Content-Type': 'application/json' },
});

const ORDER_FIELDS = 'id, order_number, client_name, route, origin, destination, status, driver_id, created_at, updated_at, loading_arrived_at, loading_finished_at, unloading_arrived_at, unloading_finished_at, free_hours, demurrage_rate, demurrage_currency, demurrage_started_at';

function createStore(sb: ReturnType<typeof createClient>): BotStore {
  return {
    async findDriverByChatId(chatId) {
      const { data, error } = await sb.from('drivers')
        .select('id, full_name, telegram_chat_id')
        .eq('telegram_chat_id', chatId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return data as DriverRecord | null;
    },

    async listActiveOrders(driverId) {
      let query = sb.from('orders').select(ORDER_FIELDS)
        .not('status', 'in', '(completed,cancelled)')
        .order('updated_at', { ascending: false });
      if (driverId) query = query.eq('driver_id', driverId);
      const { data, error } = await query;
      if (error) throw new Error(error.message);
      return (data ?? []) as OrderRecord[];
    },

    async listStatusEvents(orderIds) {
      if (!orderIds.length) return [];
      const { data, error } = await sb.from('order_events')
        .select('order_id, created_at, metadata')
        .in('order_id', orderIds)
        .eq('event_type', 'status_change')
        .order('created_at', { ascending: false });
      if (error) throw new Error(error.message);
      return data ?? [];
    },

    async listReminderEvents(orderIds) {
      if (!orderIds.length) return [];
      const { data, error } = await sb.from('order_events')
        .select('order_id, created_at, metadata')
        .in('order_id', orderIds)
        .eq('event_type', 'overdue_reminder')
        .order('created_at', { ascending: false });
      if (error) throw new Error(error.message);
      return data ?? [];
    },

    async listDriversByIds(driverIds) {
      if (!driverIds.length) return [];
      const { data, error } = await sb.from('drivers')
        .select('id, full_name, telegram_chat_id')
        .in('id', [...new Set(driverIds)]);
      if (error) throw new Error(error.message);
      return (data ?? []) as DriverRecord[];
    },

    async findOrder(orderNumber) {
      const { data, error } = await sb.from('orders').select(ORDER_FIELDS)
        .eq('order_number', orderNumber).maybeSingle();
      if (error) throw new Error(error.message);
      return data as OrderRecord | null;
    },

    async changeStatus(order, targetStatus, actor: Actor, action) {
      const { data, error } = await sb.rpc('change_order_status', {
        p_order_id: order.id,
        p_new_status: targetStatus,
        p_source: 'telegram',
        p_action: action ?? null,
        p_actor_name: actor.kind === 'driver' ? actor.driver.full_name : 'Адміністратор Telegram',
        p_telegram_chat_id: actor.chatId,
      });
      if (error) throw new Error(error.message);
      return data as unknown as { already: boolean; order: OrderRecord };
    },

    async startDemurrage(order, startedAt) {
      const { data, error } = await sb.from('orders')
        .update({ demurrage_started_at: startedAt })
        .eq('id', order.id)
        .is('demurrage_started_at', null)
        .select(ORDER_FIELDS)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (data) return { already: false, order: data as OrderRecord };

      const { data: current, error: readError } = await sb.from('orders')
        .select(ORDER_FIELDS).eq('id', order.id).single();
      if (readError) throw new Error(readError.message);
      return { already: true, order: current as OrderRecord };
    },

    async addOrderEvent(order, eventType, description, metadata) {
      const { error } = await sb.from('order_events').insert({
        order_id: order.id,
        event_type: eventType,
        description,
        metadata,
      });
      if (error) throw new Error(`Не вдалося записати історію рейса: ${error.message}`);
    },
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const secret = Deno.env.get('BOT_WEBHOOK_SECRET');
  if (!secret || req.headers.get('x-bot-secret') !== secret) return json({ error: 'Unauthorized' }, 401);

  let raw: unknown;
  try { raw = await req.json(); } catch { return json({ error: 'Невалідний JSON' }, 400); }
  const parsed = BotBody.safeParse(raw);
  if (!parsed.success) return json({ error: 'Невалідні поля', fields: parsed.error.flatten().fieldErrors }, 400);

  try {
    const url = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !serviceKey) return json({ error: 'Сервіс статусів не налаштовано' }, 500);

    const store = createStore(createClient(url, serviceKey));
    const chatId = parsed.data.chat_id;
    const adminIds = parseAdminChatIds(Deno.env.get('BOT_ADMIN_CHAT_IDS'));
    const driver = adminIds.includes(chatId) ? null : await store.findDriverByChatId(chatId);
    const actor = resolveActor(chatId, adminIds, driver);
    if (!actor) return json({ error: 'Цей Telegram chat ID не має доступу' }, 403);

    if (parsed.data.action === 'list_orders') {
      return json({ orders: await listOrders(store, actor) });
    }
    if (parsed.data.action === 'set_status') {
      const result = await setOrderStatus(store, actor, parsed.data);
      return json(result.body, result.status);
    }
    if (parsed.data.action === 'enable_demurrage') {
      const result = await enableDemurrage(store, actor, parsed.data);
      return json(result.body, result.status);
    }
    return json({ orders: await checkOverdue(store, actor, adminIds) });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Внутрішня помилка' }, 500);
  }
});
