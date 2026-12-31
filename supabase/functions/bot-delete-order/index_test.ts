import assert from 'node:assert/strict';
import { deleteFromSheet, PAID_REASON, SheetDeleteBody, type SheetOrder, type SheetDeleteStore } from './logic.ts';

const base: SheetOrder = { id: 'o1', order_number: 'ETL-2026-000001', paid_amount: 0, payment_status: 'unpaid' };

class Store implements SheetDeleteStore {
  deletes = 0;
  constructor(public record: SheetOrder | null) {}
  async findOrder() { return this.record; }
  async deleteOrder() { this.deletes += 1; return 'deleted' as const; }
}

const input = { order_number: base.order_number, source: 'sheet' as const };

Deno.test('missing order is already deleted with 200', async () => {
  const r = await deleteFromSheet(new Store(null), input);
  assert.equal(r.status, 200);
  assert.equal(r.body.already_deleted, true);
});

Deno.test('unpaid order is deleted', async () => {
  const s = new Store(base);
  const r = await deleteFromSheet(s, input);
  assert.deepEqual(r, { status: 200, body: { deleted: true, order_number: base.order_number } });
  assert.equal(s.deletes, 1);
});

Deno.test('order with paid_amount > 0 is not deleted', async () => {
  const s = new Store({ ...base, paid_amount: 100 });
  const r = await deleteFromSheet(s, input);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, PAID_REASON);
  assert.equal(s.deletes, 0);
});

Deno.test('order with payment_status other than unpaid is not deleted', async () => {
  for (const status of ['paid', 'partially_paid', 'overdue']) {
    const s = new Store({ ...base, payment_status: status });
    const r = await deleteFromSheet(s, input);
    assert.equal(r.status, 409);
    assert.equal(s.deletes, 0);
  }
});

Deno.test('body requires source sheet', () => {
  assert.equal(SheetDeleteBody.safeParse({ order_number: 'X', source: 'crm' }).success, false);
  assert.equal(SheetDeleteBody.safeParse({ order_number: 'X', source: 'sheet' }).success, true);
});

Deno.test('payment arriving during deletion is blocked by atomic shared deletion', async () => {
  const r = await deleteFromSheet({
    findOrder: async () => base,
    deleteOrder: async () => 'blocked',
  }, input);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, PAID_REASON);
});

Deno.test('concurrent deletion is already deleted', async () => {
  const r = await deleteFromSheet({
    findOrder: async () => base,
    deleteOrder: async () => 'already_deleted',
  }, input);
  assert.equal(r.status, 200);
  assert.equal(r.body.already_deleted, true);
});

Deno.test('empty order number and missing source are invalid', () => {
  assert.equal(SheetDeleteBody.safeParse({ order_number: ' ', source: 'sheet' }).success, false);
  assert.equal(SheetDeleteBody.safeParse({ order_number: 'X' }).success, false);
});
