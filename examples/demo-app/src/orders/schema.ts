export interface Order {
  id: string;
  customerId: string;
  items: { sku: string; qty: number; price: number }[];
  total: number;
  createdAt: string;
}

export function orderTotal(items: Order["items"]): number {
  return items.reduce((sum, i) => sum + i.qty * i.price, 0);
}
