import { z } from 'npm:zod@3';

export const SheetDeleteBody = z.object({
  order_number: z.string().trim().min(1).max(100),
  source: z.literal('sheet'),
});

export interface SheetOrder {
  id: string;
  order_number: string;
  paid_amount: number | null;
  payment_status: string;
}

export type DeleteOutcome = 'deleted' | 'already_deleted' | 'blocked';

export interface SheetDeleteStore {
  findOrder(orderNumber: string): Promise<SheetOrder | null>;
  /** Shared admin deletion path; never calls the Make webhook. */
  deleteOrder(order: SheetOrder): Promise<DeleteOutcome>;
}

export const PAID_REASON = 'Рейс оплачен или частично оплачен';

export const isPaidOrPartiallyPaid = (order: SheetOrder) =>
  Number(order.paid_amount ?? 0) > 0 || order.payment_status !== 'unpaid';

export async function deleteFromSheet(
  store: SheetDeleteStore,
  input: z.infer<typeof SheetDeleteBody>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const order = await store.findOrder(input.order_number);
  if (!order) {
    return { status: 200, body: { already_deleted: true, order_number: input.order_number } };
  }

  if (isPaidOrPartiallyPaid(order)) {
    return { status: 409, body: { error: PAID_REASON, order_number: order.order_number } };
  }

  const outcome = await store.deleteOrder(order);
  if (outcome === 'already_deleted') {
    return { status: 200, body: { already_deleted: true, order_number: order.order_number } };
  }
  if (outcome === 'blocked') {
    return { status: 409, body: { error: PAID_REASON, order_number: order.order_number } };
  }
  return { status: 200, body: { deleted: true, order_number: order.order_number } };
}
