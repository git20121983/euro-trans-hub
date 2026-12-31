import { z } from 'npm:zod@3';

export const CrmDeleteBody = z.object({
  order_id: z.string().uuid(),
});

export interface CrmOrder {
  id: string;
  order_number: string | null;
}

export interface SheetSyncResult {
  ok: boolean;
  skipped?: boolean;
  status?: number;
  error?: string;
}

export interface CrmDeleteDeps {
  isAdmin(): Promise<boolean>;
  findOrder(id: string): Promise<CrmOrder | null>;
  /** Sends the deletion to Make before the order is removed. */
  notifySheet(orderNumber: string): Promise<SheetSyncResult>;
  /** Deletes the order and writes the history entries. */
  deleteOrder(id: string, sheetSync: SheetSyncResult): Promise<void>;
}

export async function deleteFromCrm(
  deps: CrmDeleteDeps,
  input: z.infer<typeof CrmDeleteBody>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!(await deps.isAdmin())) {
    return { status: 403, body: { error: 'Видаляти рейси може лише адміністратор' } };
  }

  const order = await deps.findOrder(input.order_id);
  if (!order) return { status: 404, body: { error: 'Рейс не знайдено' } };

  let sheetSync: SheetSyncResult = { ok: true, skipped: true };
  if (order.order_number) {
    try {
      sheetSync = await deps.notifySheet(order.order_number);
    } catch {
      // Fetch errors may contain the private webhook URL. Never store or return them.
      sheetSync = { ok: false, error: 'Не вдалося зв’язатися з Make' };
    }
  }

  // The order is deleted even if the sheet could not be updated.
  await deps.deleteOrder(order.id, sheetSync);

  return {
    status: 200,
    body: {
      deleted: true,
      order_number: order.order_number,
      sheet_synced: sheetSync.ok,
      sheet_error: sheetSync.ok ? null : sheetSync.error ?? null,
    },
  };
}

export function buildSheetPayload(orderNumber: string, deletedBy: string, secret: string) {
  return { order_number: orderNumber, source: 'crm', deleted_by: deletedBy, secret };
}
