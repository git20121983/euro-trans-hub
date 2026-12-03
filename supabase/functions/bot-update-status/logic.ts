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

const HOUR_MS = 60 * 60 * 1000;
const OVERDUE_AFTER_MS = 48 * HOUR_MS;
const REMINDER_INTERVAL_MS = 24 * HOUR_MS;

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
  z.object({ chat_id: ChatId, action: z.literal('enable_demurrage'), order_number: OrderNumber }),
  z.object({ chat_id: ChatId, action: z.literal('check_overdue') }),
]);

export type BotInput = z.infer<typeof BotBody>;
export type SetStatusInput = Extract<BotInput, { action: 'set_status' }>;
export type EnableDemurrageInput = Extract<BotInput, { action: 'enable_demurrage' }>;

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
  loading_arrived_at?: string | null;
  loading_finished_at?: string | null;
  unloading_arrived_at?: string | null;
  unloading_finished_at?: string | null;
  free_hours?: number | null;
  demurrage_rate?: number | null;
  demurrage_currency?: string | null;
  demurrage_started_at?: string | null;
}

export interface StatusEvent {
  order_id: string;
  created_at: string;
  metadata: { new_status?: string; action?: string } | null;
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
  listReminderEvents(orderIds: string[]): Promise<StatusEvent[]>;
  listDriversByIds(driverIds: string[]): Promise<DriverRecord[]>;
  findOrder(orderNumber: string): Promise<OrderRecord | null>;
  changeStatus(
    order: OrderRecord,
    targetStatus: string,
    actor: Actor,
    action?: 'loading' | 'delivered',
  ): Promise<StatusChangeResult>;
  startDemurrage(order: OrderRecord, startedAt: string): Promise<StatusChangeResult>;
  addOrderEvent(
    order: OrderRecord,
    eventType: string,
    description: string,
    metadata: Record<string, unknown>,
  ): Promise<void>;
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

function getCurrentStatusEvent(order: OrderRecord, events: StatusEvent[]): StatusEvent | undefined {
  return events.find((item) => item.order_id === order.id && item.metadata?.new_status === order.status)
    ?? events.find((item) => item.order_id === order.id);
}

export function getStatusSince(order: OrderRecord, events: StatusEvent[]): string {
  return getCurrentStatusEvent(order, events)?.created_at ?? order.updated_at ?? order.created_at;
}

function getStatusLabel(order: OrderRecord, events: StatusEvent[]): string {
  const action = getCurrentStatusEvent(order, events)?.metadata?.action;
  if (order.status === 'planning' && action === 'loading') return 'Завантаження';
  if (order.status === 'awaiting_payment' && action === 'delivered') return 'Доставлено';
  return STATUS_LABELS[order.status] ?? order.status;
}

export function toOrderSummary(order: OrderRecord, events: StatusEvent[] = []) {
  return {
    order_number: order.order_number,
    short_code: getShortCode(order.order_number),
    client_name: order.client_name,
    route: getOrderRoute(order),
    status: order.status,
    status_label: getStatusLabel(order, events),
    status_since: getStatusSince(order, events),
  };
}

export function getStatusTarget(newStatus: SetStatusInput['new_status']): string {
  const targets: Record<SetStatusInput['new_status'], string> = {
    customs: 'customs',
    loading: 'planning',
    in_transit: 'in_transit',
    unloading: 'unloading',
    delivered: 'awaiting_payment',
  };
  return targets[newStatus];
}

function canAccessOrder(actor: Actor, order: OrderRecord | null): order is OrderRecord {
  return Boolean(order && (actor.kind === 'admin' || order.driver_id === actor.driver.id));
}

function isInactive(order: OrderRecord): boolean {
  return order.status === 'completed' || order.status === 'cancelled';
}

export async function listOrders(store: BotStore, actor: Actor) {
  const driverId = actor.kind === 'driver' ? actor.driver.id : undefined;
  const orders = await store.listActiveOrders(driverId);
  const events = await store.listStatusEvents(orders.map((order) => order.id));
  return orders.map((order) => toOrderSummary(order, events));
}

export async function setOrderStatus(store: BotStore, actor: Actor, input: SetStatusInput) {
  const order = await store.findOrder(input.order_number);
  if (!canAccessOrder(actor, order)) {
    return { status: 404, body: { error: `Активний рейс ${input.order_number} не знайдено або він вам не призначений` } };
  }
  if (isInactive(order)) {
    return { status: 409, body: { error: 'Завершений або скасований рейс не можна змінити через бота' } };
  }

  const target = getStatusTarget(input.new_status);
  const result = await store.changeStatus(
    order,
    target,
    actor,
    input.new_status === 'loading' ? 'loading' : input.new_status === 'delivered' ? 'delivered' : undefined,
  );
  const events = await store.listStatusEvents([result.order.id]);
  return {
    status: 200,
    body: {
      ...toOrderSummary(result.order, events),
      id: result.order.id,
      already: result.already,
    },
  };
}

export async function enableDemurrage(
  store: BotStore,
  actor: Actor,
  input: EnableDemurrageInput,
  now = new Date(),
) {
  const order = await store.findOrder(input.order_number);
  if (!canAccessOrder(actor, order)) {
    return { status: 404, body: { error: `Активний рейс ${input.order_number} не знайдено або він вам не призначений` } };
  }
  if (isInactive(order)) {
    return { status: 409, body: { error: 'Простій не можна увімкнути для завершеного або скасованого рейсу' } };
  }

  const existingArrival = order.status === 'unloading'
    ? order.unloading_arrived_at
    : order.status === 'planning'
      ? order.loading_arrived_at
      : null;
  const startedAt = existingArrival ?? now.toISOString();
  const result = order.demurrage_started_at
    ? { already: true, order }
    : await store.startDemurrage(order, startedAt);

  if (!result.already) {
    const freeHours = Number(result.order.free_hours ?? 4);
    const rate = Number(result.order.demurrage_rate ?? 25);
    const currency = result.order.demurrage_currency ?? 'EUR';
    const actorName = actor.kind === 'driver' ? actor.driver.full_name : 'Адміністратор Telegram';
    await store.addOrderEvent(
      result.order,
      'demurrage_enabled',
      `Простій увімкнено через Telegram: ${STATUS_LABELS[result.order.status] ?? result.order.status}. Безкоштовно ${freeHours} год, ставка ${rate} ${currency}/год.`,
      {
        chat_id: actor.chatId,
        actor_name: actorName,
        started_at: result.order.demurrage_started_at,
        free_hours: freeHours,
        demurrage_rate: rate,
        demurrage_currency: currency,
      },
    );
  }

  return {
    status: 200,
    body: {
      id: result.order.id,
      order_number: result.order.order_number,
      status: result.order.status,
      status_label: STATUS_LABELS[result.order.status] ?? result.order.status,
      demurrage_started_at: result.order.demurrage_started_at,
      already: result.already,
    },
  };
}

export async function checkOverdue(
  store: BotStore,
  actor: Actor,
  adminChatIds: string[],
  now = new Date(),
) {
  const driverId = actor.kind === 'driver' ? actor.driver.id : undefined;
  const orders = await store.listActiveOrders(driverId);
  const orderIds = orders.map((order) => order.id);
  const [statusEvents, reminderEvents, drivers] = await Promise.all([
    store.listStatusEvents(orderIds),
    store.listReminderEvents(orderIds),
    store.listDriversByIds(orders.map((order) => order.driver_id).filter((id): id is string => Boolean(id))),
  ]);
  const nowMs = now.getTime();
  const results = [];

  for (const order of orders) {
    if (order.demurrage_started_at || !['customs', 'planning', 'unloading'].includes(order.status)) continue;
    if (order.status === 'unloading' && order.unloading_finished_at) continue;
    if (order.status === 'planning' && order.loading_finished_at) continue;
    if (order.status === 'unloading' && order.unloading_arrived_at) continue;
    if (order.status === 'planning' && order.loading_arrived_at) continue;
    const currentEvent = getCurrentStatusEvent(order, statusEvents);
    if (order.status === 'planning' && currentEvent?.metadata?.action !== 'loading') continue;

    const statusSince = getStatusSince(order, statusEvents);
    const elapsedMs = nowMs - new Date(statusSince).getTime();
    if (!Number.isFinite(elapsedMs) || elapsedMs <= OVERDUE_AFTER_MS) continue;

    const lastReminder = reminderEvents.find((event) => event.order_id === order.id);
    if (lastReminder && nowMs - new Date(lastReminder.created_at).getTime() <= REMINDER_INTERVAL_MS) continue;

    const driverChatId = drivers.find((driver) => driver.id === order.driver_id)?.telegram_chat_id;
    const recipients = [...new Set([driverChatId, ...adminChatIds].filter((id): id is string => Boolean(id)))];
    const hoursInStatus = Math.floor(elapsedMs / HOUR_MS);
    const result = {
      order_number: order.order_number,
      client_name: order.client_name,
      route: getOrderRoute(order),
      status_label: getStatusLabel(order, statusEvents),
      hours_in_status: hoursInStatus,
      recipients,
    };
    await store.addOrderEvent(
      order,
      'overdue_reminder',
      `Нагадування про рейс у статусі ${result.status_label}: ${hoursInStatus} год.`,
      {
        chat_id: actor.chatId,
        recipients,
        hours_in_status: hoursInStatus,
        status: order.status,
      },
    );
    results.push(result);
  }

  return results;
}
