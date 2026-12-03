import assert from 'node:assert/strict';
import {
  BotBody,
  checkOverdue,
  enableDemurrage,
  getShortCode,
  getStatusTarget,
  listOrders,
  parseAdminChatIds,
  resolveActor,
  setOrderStatus,
  toOrderSummary,
  type Actor,
  type BotStore,
  type DriverRecord,
  type OrderRecord,
  type StatusEvent,
} from './logic.ts';

const driver: DriverRecord = { id: 'driver-1', full_name: 'Іван Петренко', telegram_chat_id: '111' };
const admin: Actor = { kind: 'admin', chatId: '999' };
const driverActor: Actor = { kind: 'driver', chatId: '111', driver };
const NOW = new Date('2026-11-30T12:00:00.000Z');

const order: OrderRecord = {
  id: 'order-1',
  order_number: 'ETL-2026-000123',
  client_name: 'Тестовий клієнт',
  route: 'Одеса - Київ',
  origin: 'Одеса',
  destination: 'Київ',
  status: 'customs',
  driver_id: driver.id,
  created_at: '2026-11-28T08:00:00.000Z',
  updated_at: '2026-11-29T08:00:00.000Z',
  free_hours: 4,
  demurrage_rate: 25,
  demurrage_currency: 'EUR',
  demurrage_started_at: null,
};

class MemoryStore implements BotStore {
  changes = 0;
  demurrageStarts = 0;
  history: { eventType: string; description: string; metadata: Record<string, unknown> }[] = [];
  lastAction?: 'loading' | 'delivered';
  forceAlready = false;
  constructor(
    public record: OrderRecord | null = order,
    public events: StatusEvent[] = [],
    public reminders: StatusEvent[] = [],
  ) {}
  async findDriverByChatId() { return driver; }
  async listActiveOrders(driverId?: string) {
    return this.record && (!driverId || this.record.driver_id === driverId) ? [this.record] : [];
  }
  async listStatusEvents() { return this.events; }
  async listReminderEvents() { return this.reminders; }
  async listDriversByIds() { return [driver]; }
  async findOrder() { return this.record; }
  async changeStatus(current: OrderRecord, targetStatus: string, _actor?: Actor, action?: 'loading' | 'delivered') {
    this.changes += 1;
    this.lastAction = action;
    const updated = { ...current, status: targetStatus };
    this.record = updated;
    return { already: this.forceAlready, order: updated };
  }
  async startDemurrage(current: OrderRecord, startedAt: string) {
    this.demurrageStarts += 1;
    if (current.demurrage_started_at) return { already: true, order: current };
    const updated = { ...current, demurrage_started_at: startedAt };
    this.record = updated;
    return { already: false, order: updated };
  }
  async addOrderEvent(_order: OrderRecord, eventType: string, description: string, metadata: Record<string, unknown>) {
    this.history.push({ eventType, description, metadata });
  }
}

Deno.test('validates chat_id, all actions and rejects closed status requests', () => {
  assert.equal(BotBody.safeParse({ action: 'list_orders' }).success, false);
  assert.equal(BotBody.safeParse({ action: 'list_orders', chat_id: 'abc' }).success, false);
  assert.equal(BotBody.safeParse({ action: 'set_status', chat_id: 111, order_number: 'ETL-1', new_status: 'completed' }).success, false);
  assert.equal(BotBody.safeParse({ action: 'set_status', chat_id: 111, order_number: 'ETL-1', new_status: 'loading' }).success, true);
  assert.equal(BotBody.safeParse({ action: 'enable_demurrage', chat_id: 111, order_number: 'ETL-1' }).success, true);
  assert.equal(BotBody.safeParse({ action: 'check_overdue', chat_id: 111 }).success, true);
});

Deno.test('parses unique admin IDs and recognizes admins before drivers', () => {
  assert.deepEqual(parseAdminChatIds('999, 222,999,wrong'), ['999', '222']);
  assert.equal(resolveActor('999', ['999'], driver)?.kind, 'admin');
  assert.equal(resolveActor('111', ['999'], driver)?.kind, 'driver');
  assert.equal(resolveActor('555', ['999'], null), null);
});

Deno.test('maps loading to planning and delivered to awaiting_payment', () => {
  assert.equal(getStatusTarget('loading'), 'planning');
  assert.equal(getStatusTarget('customs'), 'customs');
  assert.equal(getStatusTarget('in_transit'), 'in_transit');
  assert.equal(getStatusTarget('unloading'), 'unloading');
  assert.equal(getStatusTarget('delivered'), 'awaiting_payment');
});

Deno.test('uses six digits, Telegram action labels and current status timestamp', () => {
  assert.equal(getShortCode('ETL-2026-000123'), '000123');
  const loadingOrder = { ...order, status: 'planning' };
  const summary = toOrderSummary(loadingOrder, [{
    order_id: order.id,
    created_at: '2026-11-29T10:00:00.000Z',
    metadata: { new_status: 'planning', action: 'loading' },
  }]);
  assert.equal(summary.short_code, '000123');
  assert.equal(summary.status_label, 'Завантаження');
  assert.equal(summary.status_since, '2026-11-29T10:00:00.000Z');
});

Deno.test('admin lists all active orders and driver lists only assigned orders', async () => {
  const store = new MemoryStore();
  assert.equal((await listOrders(store, admin)).length, 1);
  assert.equal((await listOrders(store, driverActor)).length, 1);
  const other = new MemoryStore({ ...order, driver_id: 'driver-2' });
  assert.equal((await listOrders(other, driverActor)).length, 0);
});

Deno.test('driver cannot change another driver order', async () => {
  const store = new MemoryStore({ ...order, driver_id: 'driver-2' });
  const result = await setOrderStatus(store, driverActor, {
    action: 'set_status', chat_id: '111', order_number: order.order_number, new_status: 'in_transit',
  });
  assert.equal(result.status, 404);
  assert.equal(store.changes, 0);
});

Deno.test('bot cannot change completed or cancelled orders', async () => {
  const store = new MemoryStore({ ...order, status: 'completed' });
  const result = await setOrderStatus(store, admin, {
    action: 'set_status', chat_id: '999', order_number: order.order_number, new_status: 'customs',
  });
  assert.equal(result.status, 409);
  assert.equal(store.changes, 0);
});

Deno.test('loading and delivered use shared operation with timestamp actions', async () => {
  const loadingStore = new MemoryStore({ ...order, status: 'in_transit' });
  const loading = await setOrderStatus(loadingStore, driverActor, {
    action: 'set_status', chat_id: '111', order_number: order.order_number, new_status: 'loading',
  });
  assert.equal(loading.status, 200);
  assert.equal(loadingStore.lastAction, 'loading');
  assert.equal(loadingStore.record?.status, 'planning');

  const deliveredStore = new MemoryStore({ ...order, status: 'unloading' });
  const delivered = await setOrderStatus(deliveredStore, driverActor, {
    action: 'set_status', chat_id: '111', order_number: order.order_number, new_status: 'delivered',
  });
  assert.equal(delivered.status, 200);
  assert.equal(deliveredStore.lastAction, 'delivered');
  assert.equal(deliveredStore.record?.status, 'awaiting_payment');
  assert.notEqual(deliveredStore.record?.status, 'completed');
});

Deno.test('repeated status returns already true', async () => {
  const store = new MemoryStore();
  store.forceAlready = true;
  const result = await setOrderStatus(store, admin, {
    action: 'set_status', chat_id: '999', order_number: order.order_number, new_status: 'customs',
  });
  assert.equal(result.status, 200);
  if (!('already' in result.body)) assert.fail('Очікувався успішний результат');
  assert.equal(result.body.already, true);
});

Deno.test('enable_demurrage sets start once and writes actor metadata', async () => {
  const store = new MemoryStore();
  const first = await enableDemurrage(store, driverActor, {
    action: 'enable_demurrage', chat_id: '111', order_number: order.order_number,
  }, NOW);
  assert.equal(first.status, 200);
  assert.equal(first.body.already, false);
  assert.equal(store.record?.demurrage_started_at, NOW.toISOString());
  assert.equal(store.record?.free_hours, 4);
  assert.equal(store.history[0]?.eventType, 'demurrage_enabled');
  assert.equal(store.history[0]?.metadata.chat_id, '111');
  assert.equal(store.history[0]?.metadata.actor_name, driver.full_name);

  const second = await enableDemurrage(store, driverActor, {
    action: 'enable_demurrage', chat_id: '111', order_number: order.order_number,
  }, new Date('2026-11-30T13:00:00.000Z'));
  assert.equal(second.body.already, true);
  assert.equal(store.record?.demurrage_started_at, NOW.toISOString());
  assert.equal(store.demurrageStarts, 1);
  assert.equal(store.history.length, 1);
});

Deno.test('enable_demurrage reuses existing arrival as the start time', async () => {
  const arrivedAt = '2026-11-30T08:00:00.000Z';
  const store = new MemoryStore({ ...order, status: 'unloading', unloading_arrived_at: arrivedAt });
  const result = await enableDemurrage(store, driverActor, {
    action: 'enable_demurrage', chat_id: '111', order_number: order.order_number,
  }, NOW);
  assert.equal(result.body.demurrage_started_at, arrivedAt);
  assert.equal(store.record?.demurrage_started_at, arrivedAt);
});

Deno.test('check_overdue returns 48h orders, recipients and marks reminder', async () => {
  const store = new MemoryStore(order, [{
    order_id: order.id,
    created_at: '2026-11-28T11:00:00.000Z',
    metadata: { new_status: 'customs' },
  }]);
  const results = await checkOverdue(store, driverActor, ['999'], NOW);
  assert.equal(results.length, 1);
  assert.equal(results[0].hours_in_status, 49);
  assert.deepEqual(results[0].recipients, ['111', '999']);
  assert.equal(store.history[0]?.eventType, 'overdue_reminder');
});

Deno.test('check_overdue skips demurrage, recent reminders and ordinary planning', async () => {
  const oldEvent = { order_id: order.id, created_at: '2026-11-25T11:00:00.000Z', metadata: { new_status: 'customs' } };
  const enabled = new MemoryStore({ ...order, demurrage_started_at: '2026-11-29T11:00:00.000Z' }, [oldEvent]);
  assert.equal((await checkOverdue(enabled, admin, ['999'], NOW)).length, 0);

  const recent = new MemoryStore(order, [oldEvent], [{
    order_id: order.id,
    created_at: '2026-11-29T13:00:00.000Z',
    metadata: null,
  }]);
  assert.equal((await checkOverdue(recent, admin, ['999'], NOW)).length, 0);
  assert.equal(recent.history.length, 0);

  const planning = new MemoryStore({ ...order, status: 'planning' }, [{
    order_id: order.id,
    created_at: '2026-11-25T11:00:00.000Z',
    metadata: { new_status: 'planning' },
  }]);
  assert.equal((await checkOverdue(planning, admin, ['999'], NOW)).length, 0);
});

Deno.test('check_overdue treats an existing arrival timer as enabled and skips finished legs', async () => {
  const unloadingEvent = { order_id: order.id, created_at: '2026-11-25T11:00:00.000Z', metadata: { new_status: 'unloading' } };
  const running = new MemoryStore({
    ...order,
    status: 'unloading',
    unloading_arrived_at: '2026-11-25T11:00:00.000Z',
  }, [unloadingEvent]);
  assert.equal((await checkOverdue(running, admin, ['999'], NOW)).length, 0);

  const finished = new MemoryStore({
    ...order,
    status: 'unloading',
    unloading_finished_at: '2026-11-29T11:00:00.000Z',
  }, [unloadingEvent]);
  assert.equal((await checkOverdue(finished, admin, ['999'], NOW)).length, 0);
});

Deno.test('check_overdue includes mapped loading and uses strict 48h and 24h thresholds', async () => {
  const loadingEvent = { order_id: order.id, created_at: '2026-11-28T11:00:00.000Z', metadata: { new_status: 'planning', action: 'loading' } };
  const loading = new MemoryStore({ ...order, status: 'planning' }, [loadingEvent]);
  assert.equal((await checkOverdue(loading, admin, ['999'], NOW)).length, 1);

  const exactly48 = new MemoryStore(order, [{
    order_id: order.id,
    created_at: '2026-11-28T12:00:00.000Z',
    metadata: { new_status: 'customs' },
  }]);
  assert.equal((await checkOverdue(exactly48, admin, ['999'], NOW)).length, 0);

  const oldEvent = { order_id: order.id, created_at: '2026-11-25T12:00:00.000Z', metadata: { new_status: 'customs' } };
  const exactly24 = new MemoryStore(order, [oldEvent], [{
    order_id: order.id,
    created_at: '2026-11-29T12:00:00.000Z',
    metadata: null,
  }]);
  assert.equal((await checkOverdue(exactly24, admin, ['999'], NOW)).length, 0);
});
