export const SHIPPING_FEE = 500;
export const FREE_SHIPPING_FROM = 5000;

export function shippingFee(subtotal: number): number {
  return subtotal >= FREE_SHIPPING_FROM ? 0 : SHIPPING_FEE;
}
