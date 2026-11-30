import { supabase } from "@/integrations/supabase/client";
import type { Tables } from "@/integrations/supabase/types";

export type OrderStatusSource = "admin_panel" | "driver_app";
export type OrderStatusAction = "loading" | "delivered";

export interface OrderStatusChangeResult {
  already: boolean;
  order: Tables<"orders">;
}

/** Єдина точка зміни статусу: та сама DB-функція використовується CRM, водієм і Telegram-ботом. */
export async function changeOrderStatus(
  orderId: string,
  newStatus: string,
  source: OrderStatusSource,
  action?: OrderStatusAction,
) {
  const { data, error } = await supabase.rpc("change_order_status", {
    p_order_id: orderId,
    p_new_status: newStatus,
    p_source: source,
    p_action: action ?? null,
  });

  return {
    data: data as unknown as OrderStatusChangeResult | null,
    error,
  };
}
