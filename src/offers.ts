// Demo offers. Prices are worked out here, in code, never by the model.
export type OrderType = 'delivery' | 'takeaway';
export interface Offer { code: string; title: string; detail: string; percent?: number; flat?: number; cap?: number; min: number; until?: string; firstOrderOnly?: boolean; only?: OrderType }

export const OFFERS: Offer[] = [
  { code: 'XMAS25', title: 'Christmas feast: 25% off', detail: 'Up to ₹125 off orders of ₹299 or more, until 2 January.', percent: 25, cap: 125, min: 299, until: '2027-01-02T23:59:59+05:30' },
  { code: 'WELCOME50', title: '₹50 off your first order', detail: 'On orders of ₹199 or more.', flat: 50, min: 199, firstOrderOnly: true },
  { code: 'PICKUP10', title: '10% off takeaway', detail: 'Up to ₹80 off when you collect it yourself.', percent: 10, cap: 80, min: 149, only: 'takeaway' },
];

/** Returns the rupees off, or the reason the code cannot be used. */
export function discountFor(code: string, subtotal: number, type: OrderType, firstOrder: boolean, at: Date): { discount: number } | { reason: string } {
  const o = OFFERS.find((x) => x.code === code.trim().toUpperCase());
  if (!o) return { reason: 'Unknown coupon code' };
  if (o.until && at > new Date(o.until)) return { reason: `${o.code} has expired` };
  if (o.only && o.only !== type) return { reason: `${o.code} is for ${o.only} only` };
  if (o.firstOrderOnly && !firstOrder) return { reason: `${o.code} is only for your first order` };
  if (subtotal < o.min) return { reason: `Add ₹${o.min - subtotal} more to use ${o.code}` };
  return { discount: Math.min(o.flat ?? Math.floor((subtotal * o.percent!) / 100), o.cap ?? Infinity) };
}
