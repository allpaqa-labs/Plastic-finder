import { shippingFee } from "./shipping.ts";

export interface Item {
  name: string;
  unitPrice: number;
  quantity: number;
}

export function subtotal(items: readonly Item[]): number {
  let sum = 0;
  for (const item of items) {
    if (!Number.isInteger(item.quantity) || item.quantity < 1) {
      throw new RangeError(`数量が正しくありません: ${item.name}`);
    }
    sum += item.unitPrice * item.quantity;
  }
  return sum;
}

export function total(items: readonly Item[]): number {
  if (items.length === 0) return 0;
  const sum = subtotal(items);
  return sum + shippingFee(sum);
}
