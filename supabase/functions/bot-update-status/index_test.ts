import assert from 'node:assert/strict';
import {
  BotBody,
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
  type StatusChangeResult,
  type StatusEvent,
} from './logic.ts';

const driver: DriverRecord = { id: 'driver-1', full_name: 'Іван Петренко', telegram_chat_id: '111' };
const admin: Actor = { kind: 'admin', chatId: '999' };
const driverActor: Actor = { kind: 'driver', chatId: '111', driver };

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
};

class MemoryStore implements BotStore {
  changes = 0;
  result: StatusChangeResult = { already: false, order };
  constructor(public record: OrderRecord | null = order, public events: StatusEvent[] = []) {}
  async findDriverByChatId() { return driver; }
  async listActiveOrders(driverId?: string) {
    return this.record && (!driverId || this.record.driver_id === driverId) ? [this.record] : [];
  }
  async listStatusEvents() { return this.events; }
  async findOrder() { return this.record; }
  async changeStatus(_order: OrderRecord, targetStatus: string, _actor?: Actor, _action?: 'loading' | 'delivered') {
    this.changes += 1;
    return { ...this.result, order: { ...this.result.order, status: targetStatus } };
  }
}

Deno.test('validates chat_id, actions and allowed requested statuses', () => {
  assert.equal(BotBody.safeParse({ action: 'list_orders' }).success, false);
  assert.equal(BotBody.safeParse({ action: 'list_orders', chat_id: 'abc' }).success, false);
  assert.equal(BotBody.safeParse({ action: 'set_status', chat_id: 111, order_number: 'ETL-1', new_status: 'completed' }).success, false);
  assert.equal(BotBody.safeParse({ action: 'set_status', chat_id: 111, order_number: 'ETL-1', new_status: 'loading' }).success, true);
});

Deno.test('parses unique admin IDs and recognizes admins before drivers', () => {
  assert.deepEqual(parseAdminChatIds('999, 222,999,wrong'), ['999', '222']);
  assert.equal(resolveActor('999', ['999'], driver)?.kind, 'admin');
  assert.equal(resolveActor('111', ['999'], driver)?.kind, 'driver');
  assert.equal(resolveActor('555', ['999'], null), null);
});

Deno.test('maps loading to planning and never creates another status', () => {
  assert.equal(getStatusTarget('loading'), 'planning');
  assert.equal(getStatusTarget('customs'), 'customs');
  assert.equal(getStatusTarget('in_transit'), 'in_transit');
  assert.equal(getStatusTarget('unloading'), 'unloading');
  assert.equal(getStatusTarget('delivered'), 'awaiting_payment');
});

Deno.test('uses the last six digits and current status history timestamp', () => {
  assert.equal(getShortCode('ETL-2026-000123'), '000123');
  const summary = toOrderSummary(order, [{
    order_id: order.id,
    created_at: '2026-11-29T10:00:00.000Z',
    metadata: { new_status: 'customs' },
  }]);
  assert.equal(summary.short_code, '000123');
  assert.equal(summary.status_label, 'Митниця');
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

Deno.test('loading uses shared status operation with loading timestamp action', async () => {
  const store = new MemoryStore({ ...order, status: 'planning' });
  let action: string | undefined;
  store.changeStatus = async (current, target, _actor, requestedAction) => {
    store.changes += 1;
    action = requestedAction;
    return { already: false, order: { ...current, status: target } };
  };
  const result = await setOrderStatus(store, driverActor, {
    action: 'set_status', chat_id: '111', order_number: order.order_number, new_status: 'loading',
  });
  assert.equal(result.status, 200);
  if (!('status' in result.body)) assert.fail('Очікувався успішний результат');
  assert.equal(result.body.status, 'planning');
  assert.equal(action, 'loading');
  assert.equal(store.changes, 1);
});
