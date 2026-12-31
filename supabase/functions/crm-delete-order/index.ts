import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { buildSheetPayload, CrmDeleteBody, deleteFromCrm, type SheetSyncResult } from './logic.ts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

async function sendToMake(orderNumber: string, deletedBy: string): Promise<SheetSyncResult> {
  const url = Deno.env.get('MAKE_ORDER_DELETED_WEBHOOK_URL');
  const secret = Deno.env.get('BOT_WEBHOOK_SECRET');
  if (!url) return { ok: false, error: 'Адресу вебхука Make не налаштовано' };
  if (!secret) return { ok: false, error: 'Секрет бота не налаштовано' };
  try {
    if (new URL(url).protocol !== 'https:') return { ok: false, error: 'Вебхук Make має використовувати HTTPS' };
  } catch {
    return { ok: false, error: 'Некоректна адреса вебхука Make' };
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildSheetPayload(orderNumber, deletedBy, secret)),
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  await res.body?.cancel();
  return res.ok ? { ok: true, status: res.status } : { ok: false, status: res.status, error: `Make відповів ${res.status}` };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const authHeader = req.headers.get('Authorization') ?? '';
  const token = authHeader.replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'Unauthorized' }, 401);

  const url = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  if (!url || !anonKey) return json({ error: 'Сервіс не налаштовано' }, 500);

  const sb = createClient(url, anonKey, { global: { headers: { Authorization: authHeader } } });
  const { data: userData, error: userError } = await sb.auth.getUser(token);
  if (userError || !userData.user) return json({ error: 'Unauthorized' }, 401);
  const user = userData.user;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json({ error: 'Невалідний JSON' }, 400);
  }
  const parsed = CrmDeleteBody.safeParse(raw);
  if (!parsed.success) {
    return json({ error: 'Невалідні поля', fields: parsed.error.flatten().fieldErrors }, 400);
  }

  const { data: profile } = await sb.from('profiles').select('full_name').eq('user_id', user.id).maybeSingle();
  const deletedBy = (profile?.full_name && profile.full_name.trim()) || user.email || user.id;

  try {
    const result = await deleteFromCrm({
      async isAdmin() {
        const { data, error } = await sb.rpc('has_role', { _user_id: user.id, _role: 'admin' });
        if (error) throw new Error(error.message);
        return data === true;
      },
      async findOrder(id) {
        const { data, error } = await sb.from('orders').select('id, order_number').eq('id', id).maybeSingle();
        if (error) throw new Error(error.message);
        return data;
      },
      notifySheet: (orderNumber) => sendToMake(orderNumber, deletedBy),
      async deleteOrder(id, sheetSync) {
        const { data, error } = await sb.rpc('delete_order', {
          p_order_id: id,
          p_source: 'crm',
          p_actor_name: deletedBy,
          p_sheet_sync: sheetSync,
        });
        if (error) throw new Error(error.message);
        if (!data?.deleted && !data?.already_deleted) throw new Error('Не вдалося видалити рейс');
      },
    }, parsed.data);
    return json(result.body, result.status);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Внутрішня помилка' }, 500);
  }
});
