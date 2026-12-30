import { total } from "./cart.ts";
import { formatYen } from "./money.ts";

const items = [
  { name: "ノート", unitPrice: 200, quantity: 3 },
  { name: "万年筆", unitPrice: 3200, quantity: 1 },
];

console.log(`お支払い金額: ${formatYen(total(items))}`);
