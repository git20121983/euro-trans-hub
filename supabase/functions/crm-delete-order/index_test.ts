import assert from 'node:assert/strict';
import { buildSheetPayload, deleteFromCrm, type CrmDeleteDeps, type SheetSyncResult } from './logic.ts';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';

function deps(overrides: Partial<CrmDeleteDeps> = {}) {
  const calls = { notified: [] as string[], deleted: [] as SheetSyncResult[] };
  const d: CrmDeleteDeps = {
    isAdmin: async () => true,
    findOrder: async () => ({ id: ORDER_ID, order_number: 'ETL-2026-000001' }),
    notifySheet: async (n) => { calls.notified.push(n); return { ok: true, status: 200 }; },
    deleteOrder: async (_id, s) => { calls.deleted.push(s); },
    ...overrides,
  };
  return { d, calls };
}

Deno.test('non-admin cannot delete and nothing is sent', async () => {
  const { d, calls } = deps({ isAdmin: async () => false });
  const r = await deleteFromCrm(d, { order_id: ORDER_ID });
  assert.equal(r.status, 403);
  assert.equal(calls.notified.length, 0);
  assert.equal(calls.deleted.length, 0);
});

Deno.test('sends webhook before deleting and reports sync ok', async () => {
  const order: string[] = [];
  const { d } = deps({
    notifySheet: async () => { order.push('notify'); return { ok: true }; },
    deleteOrder: async () => { order.push('delete'); },
  });
  const r = await deleteFromCrm(d, { order_id: ORDER_ID });
  assert.deepEqual(order, ['notify', 'delete']);
  assert.equal(r.body.sheet_synced, true);
});

Deno.test('webhook failure still deletes and records failure', async () => {
  const { d, calls } = deps({ notifySheet: async () => { throw new Error('timeout'); } });
  const r = await deleteFromCrm(d, { order_id: ORDER_ID });
  assert.equal(r.status, 200);
  assert.equal(r.body.deleted, true);
  assert.equal(r.body.sheet_synced, false);
  assert.equal(calls.deleted[0].ok, false);
  assert.equal(calls.deleted[0].error, 'Не вдалося зв’язатися з Make');
});

Deno.test('non-success Make response still deletes', async () => {
  const { d, calls } = deps({ notifySheet: async () => ({ ok: false, status: 503, error: 'Make відповів 503' }) });
  const r = await deleteFromCrm(d, { order_id: ORDER_ID });
  assert.equal(r.body.sheet_synced, false);
  assert.equal(calls.deleted[0].status, 503);
});

Deno.test('order without number is deleted without webhook', async () => {
  const { d, calls } = deps({ findOrder: async () => ({ id: ORDER_ID, order_number: null }) });
  const r = await deleteFromCrm(d, { order_id: ORDER_ID });
  assert.equal(calls.notified.length, 0);
  assert.equal(r.body.sheet_synced, true);
});

Deno.test('missing order returns 404', async () => {
  const { d } = deps({ findOrder: async () => null });
  const r = await deleteFromCrm(d, { order_id: ORDER_ID });
  assert.equal(r.status, 404);
});

Deno.test('payload has required shape', () => {
  assert.deepEqual(buildSheetPayload('ETL-1', 'Адмін', 's'), {
    order_number: 'ETL-1', source: 'crm', deleted_by: 'Адмін', secret: 's',
  });
});
