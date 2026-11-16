import type { Order } from "../orders/schema.ts";

export async function confirmPayment(order: Order, charge: (amount: number) => Promise<boolean>): Promise<"paid" | "failed"> {
  return (await charge(order.total)) ? "paid" : "failed";
}
