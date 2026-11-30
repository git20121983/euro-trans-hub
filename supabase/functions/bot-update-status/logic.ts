import { z } from 'npm:zod@3';

export const STATUS_LABELS: Record<string, string> = {
  new: 'Нове',
  planning: 'Планування',
  customs: 'Митниця',
  in_transit: 'В дорозі',
  unloading: 'Розвантаження',
  awaiting_payment: 'Очікує оплати',
  completed: 'Завершено',
  cancelled: 'Скасовано',
};

const ChatId = z.union([z.string(), z.number()])
  .transform((value) => String(value).trim())
  .refine((value) => /^-?\d+$/.test(value), 'chat_id має бути числовим Telegram ID');

const OrderNumber = z.string().trim().min(1).max(100);

export const BotBody = z.discriminatedUnion('action', [
  z.object({ chat_id: ChatId, action: z.literal('list_orders') }),
  z.object({
    chat_id: ChatId,
    action: z.literal('set_status'),
    order_number: OrderNumber,
    new_status: z.enum(['customs', 'loading', 'in_transit', 'unloading', 'delivered']),
  }),
]);

export type BotInput = z.infer<typeof BotBody>;
export type SetStatusInput = Extract<BotInput, { action: 'set_status' }>;

export interface DriverRecord {
  id: string;
  full_name: string;
  telegram_chat_id: string | null;
}

export interface OrderRecord {
  id: string;
  order_number: string;
  client_name: string;
  route: string | null;
  origin: string | null;
  destination: string | null;
  status: string;
  driver_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface StatusEvent {
  order_id: string;
  created_at: string;
  metadata: { new_status?: string } | null;
}

export type Actor =
  | { kind: 'admin'; chatId: string }
  | { kind: 'driver'; chatId: string; driver: DriverRecord };

export interface StatusChangeResult {
  already: boolean;
  order: OrderRecord;
}

export interface BotStore {
  findDriverByChatId(chatId: string): Promise<DriverRecord | null>;
  listActiveOrders(driverId?: string): Promise<OrderRecord[]>;
  listStatusEvents(orderIds: string[]): Promise<StatusEvent[]>;
  findOrder(orderNumber: string): Promise<OrderRecord | null>;
  changeStatus(
    order: OrderRecord,
    targetStatus: string,
    actor: Actor,
    action?: 'loading' | 'delivered',
  ): Promise<StatusChangeResult>;
}

export function parseAdminChatIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(',').map((value) => value.trim()).filter((value) => /^-?\d+$/.test(value)))];
}

export function resolveActor(chatId: string, adminChatIds: string[], driver: DriverRecord | null): Actor | null {
  if (adminChatIds.includes(chatId)) return { kind: 'admin', chatId };
  if (driver) return { kind: 'driver', chatId, driver };
  return null;
}

export function getShortCode(orderNumber: string): string {
  const digits = orderNumber.replace(/\D/g, '');
  return digits.slice(-6);
}

export function getOrderRoute(order: Pick<OrderRecord, 'route' | 'origin' | 'destination'>): string {
  return order.route?.trim() || [order.origin, order.destination].filter(Boolean).join(' - ');
}

export function getStatusSince(order: OrderRecord, events: StatusEvent[]): string {
  const event = events.find((item) => item.order_id === order.id && item.metadata?.new_status === order.status)
    ?? events.find((item) => item.order_id === order.id);
  return event?.created_at ?? order.updated_at ?? order.created_at;
}

export function toOrderSummary(order: OrderRecord, events: StatusEvent[] = []) {
  return {
    order_number: order.order_number,
    short_code: getShortCode(order.order_number),
    client_name: order.client_name,
    route: getOrderRoute(order),
    status: order.status,
    status_label: STATUS_LABELS[order.status] ?? order.status,
    status_since: getStatusSince(order, events),
  };
}

export function getStatusTarget(newStatus: SetStatusInput['new_status']): string | null {
  const targets: Partial<Record<SetStatusInput['new_status'], string>> = {
    customs: 'customs',
    loading: 'planning',
    in_transit: 'in_transit',
    unloading: 'unloading',
    delivered: 'awaiting_payment',
  };
  return targets[newStatus] ?? null;
}

export async function listOrders(store: BotStore, actor: Actor) {
  const driverId = actor.kind === 'driver' ? actor.driver.id : undefined;
  const orders = await store.listActiveOrders(driverId);
  const events = await store.listStatusEvents(orders.map((order) => order.id));
  return orders.map((order) => toOrderSummary(order, events));
}

export async function setOrderStatus(store: BotStore, actor: Actor, input: SetStatusInput) {
  const order = await store.findOrder(input.order_number);
  if (!order || (actor.kind === 'driver' && order.driver_id !== actor.driver.id)) {
    return { status: 404, body: { error: `Активний рейс ${input.order_number} не знайдено або він вам не призначений` } };
  }
  if (order.status === 'completed' || order.status === 'cancelled') {
    return { status: 409, body: { error: 'Завершений або скасований рейс не можна змінити через бота' } };
  }

  const target = getStatusTarget(input.new_status);
  if (!target) return { status: 400, body: { error: 'Невідомий статус' } };

  const result = await store.changeStatus(
    order,
    target,
    actor,
    input.new_status === 'loading' ? 'loading' : input.new_status === 'delivered' ? 'delivered' : undefined,
  );
  return {
    status: 200,
    body: {
      ...toOrderSummary(result.order),
      id: result.order.id,
      already: result.already,
    },
  };
}
