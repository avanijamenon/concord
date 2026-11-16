import type { Order } from "../orders/schema.ts";
import { formatMoney } from "../shared/format.ts";

export function invoiceLine(order: Order): string {
  return `Invoice for order ${order.id}: ${formatMoney(order.total)}`;
}
