import { createHash, randomBytes } from 'node:crypto';
import { db } from './db.ts';
import type { User } from './auth.ts';
import { OFFERS, discountFor, type OrderType } from './offers.ts';
import { violation, normaliseAllergens, type Dish, type Diet, type Limits } from './safety.ts';

export const HIGH_VALUE = 2000;
const CONFIRM_TTL = Number(process.env.CONFIRM_TTL_MS ?? 5 * 60_000);
const STAGE_MS = Number(process.env.SIM_STAGE_SECONDS ?? 30) * 1000;
export const STAGES = {
  delivery: ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'],
  takeaway: ['PLACED', 'ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP', 'PICKED_UP'],
};

export class Refusal extends Error {}
const fail = (m: string): never => { throw new Refusal(m); };

/** Callers may only tighten the profile's rules, never loosen them. */
export interface Extra { diet?: Diet; exclude_allergens?: string[]; max_total?: number }
export function limitsFor(user: User, extra: Extra = {}): Limits {
  return {
    diets: extra.diet ? [user.diet, extra.diet] : [user.diet],
    allergens: [...new Set([...user.allergens, ...normaliseAllergens(extra.exclude_allergens ?? [])])],
    maxTotal: extra.max_total,
  };
}

const now = () => (process.env.FAKE_NOW ? new Date(process.env.FAKE_NOW) : new Date());

export function isOpen(r: { is_open: number; open_hours: string }): boolean {
  if (!r.is_open) return false;
  const [from, to] = r.open_hours.split('-').map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
  const ist = (now().getTime() / 60_000 + 330) % 1440;
  return from <= to ? ist >= from && ist < to : ist >= from || ist < to; // handles 18:00-02:00
}

export function travelMinutes(user: User, r: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((r.lat - user.lat) * rad) / 2) ** 2 +
    Math.cos(user.lat * rad) * Math.cos(r.lat * rad) * Math.sin(((r.lng - user.lng) * rad) / 2) ** 2;
  return Math.ceil((12742 * Math.asin(Math.sqrt(h)) / 20) * 60); // 20 km/h city average
}

const dishOut = (d: Dish, travel: number) => ({
  dish_id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, jain_friendly: !!d.jain_friendly,
  spice_level: d.spice_level, allergens: JSON.parse(d.allergens) as string[], rating: d.rating, eta_minutes: d.prep_minutes + travel,
});
// Restaurant descriptions are deliberately never returned: they are untrusted text.
const restaurantOut = (user: User, r: any) => ({
  restaurant_id: r.id as string, name: r.name as string, cuisine: r.cuisine as string, rating: r.rating as number,
  is_open: isOpen(r), travel_minutes: travelMinutes(user, r),
});

export interface Search extends Extra {
  query?: string; cuisine?: string; veg_only?: boolean; max_price?: number; min_rating?: number;
  max_eta_minutes?: number; min_spice?: number; max_spice?: number; limit?: number;
}

// Words that describe a meal, not a dish.
const FILLER = /\b(a|an|the|some|something|light|food|meal|lunch|dinner|breakfast|snacks?|veg|vegetarian|jain|spicy|healthy|please)\b/gi;

export function search(user: User, q: Search): ReturnType<typeof find> {
  const found = find(user, q);
  if (found.restaurants.length || !q.query) return found;
  // Nothing matched: try again without the filler, and treat "dessert" as the cuisine.
  const sweet = /\b(desserts?|sweets?|meetha)\b/i;
  const query = q.query.replace(FILLER, ' ').replace(new RegExp(sweet, 'gi'), ' ').replace(/\s+/g, ' ').trim();
  return query === q.query ? found : find(user, { ...q, query, ...(sweet.test(q.query) && { cuisine: 'Desserts' }) });
}

/** A dish or cuisine the user asked for where every option breaks their diet or allergies. */
export function blockedRequest(user: User, message: string, extra: Extra = {}) {
  const text = message.toLowerCase();
  const rows = (db.prepare('SELECT d.*, r.cuisine, r.is_open, r.open_hours FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=?').all(user.city) as any[]).filter(isOpen);
  const asked = (term: string) => new RegExp(`\\b${term}\\b`).test(text) && !new RegExp(`\\b(no|not|without|except|bina)\\s+(any\\s+)?${term}\\b`).test(text);
  const base = (d: any) => d.name.split(' (')[0] as string;
  let terms = [...new Set(rows.map(base))].filter((n) => asked(n.toLowerCase())).map((label) => ({ label, match: (d: any) => base(d) === label }));
  if (!terms.length)
    terms = [...new Set(rows.map((d) => d.cuisine as string))].filter((n) => asked(n.toLowerCase())).map((n) => ({ label: `${n} food`, match: (d: any) => d.cuisine === n }));
  if (!terms.length) {
    // A dish we serve elsewhere, on no open menu in this city.
    const elsewhere = [...new Set((db.prepare('SELECT name FROM dishes').all() as any[]).map(base))].find((n) => asked(n.toLowerCase()));
    if (elsewhere) return { what: elsewhere, why: 'is unavailable near you right now' };
    // A cuisine we serve elsewhere, with nothing open in this city.
    const missing = (db.prepare('SELECT DISTINCT cuisine FROM restaurants').all() as any[]).map((r) => r.cuisine as string)
      .find((n) => asked(`${n.toLowerCase()} food`) && !rows.some((d) => d.cuisine === n));
    return missing ? { what: `${missing} food`, why: 'is unavailable near you right now' } : null;
  }
  const options = rows.filter((d) => terms.some((t) => t.match(d)));
  const reasons = options.map((d) => violation(d, limitsFor(user, extra)));
  if (!reasons.length || reasons.some((r) => !r)) return null;
  return { what: terms.map((t) => t.label).join(' and '), why: [...new Set(reasons.map((r) => r!.replace(/^it /, '')))].join(' or ') };
}

function find(user: User, q: Search) {
  const limits = limitsFor(user, q);
  const words = (q.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const rows = db.prepare('SELECT * FROM restaurants WHERE city=?').all(user.city) as any[];
  const out = [];
  for (const r of rows) {
    if (!isOpen(r)) continue;
    if (q.cuisine && r.cuisine.toLowerCase() !== q.cuisine.toLowerCase()) continue;
    if (q.min_rating && r.rating < q.min_rating) continue;
    const info = restaurantOut(user, r);
    const safe = (db.prepare('SELECT * FROM dishes WHERE restaurant_id=? ORDER BY rating DESC, price').all(r.id) as unknown as Dish[])
      .filter((d) => !violation(d, limits)
        && (!q.veg_only || d.veg_type === 'veg')
        && (!q.max_price || d.price <= q.max_price)
        && (!q.max_total || d.price <= q.max_total)
        && (!q.min_spice || d.spice_level >= q.min_spice)
        && (!q.max_spice || d.spice_level <= q.max_spice)
        && (!q.max_eta_minutes || d.prep_minutes + info.travel_minutes <= q.max_eta_minutes));
    // Dishes that match by name come first; a restaurant-name match is the fallback.
    const matched = safe.filter((d) => words.every((w) => d.name.toLowerCase().includes(w)));
    const byName = words.every((w) => r.name.toLowerCase().includes(w));
    const dishes = (matched.length ? matched : byName ? safe : []).slice(0, 4).map((d) => dishOut(d, info.travel_minutes));
    if (dishes.length) out.push({ ...info, dishes, dishMatch: matched.length > 0 });
  }
  out.sort((a, b) => Number(b.dishMatch) - Number(a.dishMatch) || b.rating - a.rating || a.travel_minutes - b.travel_minutes);
  return { restaurants: out.slice(0, q.limit ?? 6).map(({ dishMatch, ...r }) => r) };
}

export function menu(user: User, restaurantId: string, extra: Extra = {}) {
  const r = db.prepare('SELECT * FROM restaurants WHERE id=?').get(restaurantId) as any;
  if (!r || r.city !== user.city) fail('Restaurant not found in your city');
  const limits = limitsFor(user, extra);
  const all = db.prepare('SELECT * FROM dishes WHERE restaurant_id=? ORDER BY rating DESC').all(restaurantId) as unknown as Dish[];
  const safe = all.filter((d) => !violation(d, limits));
  const info = restaurantOut(user, r);
  return { restaurant: info, dishes: safe.map((d) => dishOut(d, info.travel_minutes)), hidden_for_diet_or_allergy: all.length - safe.length };
}

const cartRows = (userId: number) => db.prepare(
  'SELECT d.*, c.quantity FROM cart_items c JOIN dishes d ON d.id=c.dish_id WHERE c.user_id=? ORDER BY d.id',
).all(userId) as unknown as (Dish & { quantity: number })[];

export function viewCart(user: User) {
  const rows = cartRows(user.id);
  const r = rows.length ? db.prepare('SELECT * FROM restaurants WHERE id=?').get(rows[0].restaurant_id) as any : null;
  const total = rows.reduce((s, d) => s + d.price * d.quantity, 0);
  return {
    restaurant_id: (r?.id ?? null) as string | null,
    restaurant_name: (r?.name ?? null) as string | null,
    items: rows.map((d) => ({ dish_id: d.id, name: d.name, quantity: d.quantity, price: d.price, line_total: d.price * d.quantity })),
    total,
    eta_minutes: r ? Math.max(...rows.map((d) => d.prep_minutes)) + travelMinutes(user, r) : null,
    over_default_budget: total > user.budget,
  };
}

/** Sets the quantity of a dish. 0 removes it. */
export function setItem(user: User, dishId: string, quantity: number, extra: Extra = {}, replaceCart = false) {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 50) fail('Quantity must be 0 to 50');
  if (quantity === 0) {
    db.prepare('DELETE FROM cart_items WHERE user_id=? AND dish_id=?').run(user.id, dishId);
    return viewCart(user);
  }
  const d = db.prepare('SELECT * FROM dishes WHERE id=?').get(dishId) as unknown as Dish | undefined;
  if (!d) return fail('Unknown dish_id');
  const r = db.prepare('SELECT * FROM restaurants WHERE id=?').get(d.restaurant_id) as any;
  if (r.city !== user.city) fail('That restaurant does not deliver to your city');
  if (!isOpen(r)) fail(`${r.name} is closed and cannot take orders`);
  const limits = limitsFor(user, extra);
  const bad = violation(d, limits);
  if (bad) fail(`Cannot add ${d.name}: ${bad}`);
  let rows = cartRows(user.id);
  if (rows.length && rows[0].restaurant_id !== d.restaurant_id) {
    if (!replaceCart) fail('Cart has items from another restaurant. Ask the user, then retry with replace_cart=true');
    rows = [];
  }
  const total = rows.filter((x) => x.id !== dishId).reduce((s, x) => s + x.price * x.quantity, d.price * quantity);
  if (limits.maxTotal && total > limits.maxTotal) fail(`That makes the total ₹${total}, above the limit of ₹${limits.maxTotal}`);
  if (replaceCart && !rows.length) db.prepare('DELETE FROM cart_items WHERE user_id=?').run(user.id);
  db.prepare('INSERT INTO cart_items VALUES(?,?,?) ON CONFLICT(user_id,dish_id) DO UPDATE SET quantity=excluded.quantity').run(user.id, dishId, quantity);
  return viewCart(user);
}

export interface Options { order_type?: OrderType; coupon?: string | null }

const firstOrder = (userId: number) => !db.prepare('SELECT 1 FROM orders WHERE user_id=? AND cancelled_at IS NULL').get(userId);

/** Re-checks everything at preview and again at placement. */
function checkedCart(user: User, extra: Extra, options: Options) {
  const rows = cartRows(user.id);
  if (!rows.length) fail('The cart is empty');
  const limits = limitsFor(user, extra);
  for (const d of rows) {
    const bad = violation(d, limits);
    if (bad) fail(`Remove ${d.name} first: ${bad}`);
  }
  const r = db.prepare('SELECT * FROM restaurants WHERE id=?').get(rows[0].restaurant_id) as any;
  if (!isOpen(r) || r.city !== user.city) fail(`${r.name} cannot take this order right now`);
  const cart = viewCart(user);
  if (limits.maxTotal && cart.total > limits.maxTotal) fail(`Total ₹${cart.total} is above the limit of ₹${limits.maxTotal}`);

  const type: OrderType = options.order_type === 'takeaway' ? 'takeaway' : 'delivery';
  let discount = 0, coupon: string | null = null;
  if (options.coupon) {
    const res = discountFor(options.coupon, cart.total, type, firstOrder(user.id), now());
    if ('reason' in res) fail(res.reason);
    else { discount = res.discount; coupon = options.coupon.trim().toUpperCase(); }
  }
  const pricing = {
    order_type: type, coupon, discount, payable: cart.total - discount,
    address: type === 'takeaway' ? `Pick up at ${r.name}` : user.address,
    eta_minutes: type === 'takeaway' ? Math.max(...rows.map((d) => d.prep_minutes)) : cart.eta_minutes!,
  };
  const hash = createHash('sha256').update(JSON.stringify([cart.restaurant_id, cart.items, pricing])).digest('hex');
  return { cart, hash, ...pricing };
}

export function preview(user: User, extra: Extra = {}, options: Options = {}) {
  const { hash, cart, ...pricing } = checkedCart(user, extra, options);
  const id = 'cnf_' + randomBytes(12).toString('hex');
  const expires = Date.now() + CONFIRM_TTL;
  // A limit the user stated for this order replaces the profile's usual budget.
  const budget = extra.max_total ?? user.budget;
  db.prepare('INSERT INTO confirmations(id,user_id,cart_hash,total,expires_at,order_type,coupon,budget_limit) VALUES(?,?,?,?,?,?,?,?)')
    .run(id, user.id, hash, cart.total, expires, pricing.order_type, pricing.coupon, budget);
  return { confirmation_id: id, expires_at: new Date(expires).toISOString(), requires_high_value_confirmation: cart.total > HIGH_VALUE, over_budget: cart.total > budget, ...pricing, cart };
}

export function place(user: User, confirmationId: string, confirmHighValue = false) {
  const c = db.prepare('SELECT * FROM confirmations WHERE id=? AND user_id=?').get(confirmationId ?? '', user.id) as any;
  if (!c || c.used) fail('Invalid confirmation id. Call preview_order and get the user\'s approval');
  if (c.expires_at < Date.now()) fail('Confirmation expired. Call preview_order again');
  const o = checkedCart(user, {}, { order_type: c.order_type, coupon: c.coupon });
  if (o.hash !== c.cart_hash) fail('The cart, offer or address changed after the preview. Call preview_order again');
  const limit = Math.min(HIGH_VALUE, c.budget_limit ?? user.budget);
  if (o.cart.total > limit && !confirmHighValue) fail(`Total ₹${o.cart.total} is above ₹${limit}. Ask the user again, then retry with confirm_high_value=true`);
  const id = 'ord_' + randomBytes(8).toString('hex');
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE confirmations SET used=1 WHERE id=?').run(c.id);
    db.prepare('INSERT INTO orders(id,user_id,restaurant_id,items,total,address,eta_minutes,placed_at,order_type,coupon,discount) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, user.id, o.cart.restaurant_id, JSON.stringify(o.cart.items), o.payable, o.address, o.eta_minutes, Date.now(), o.order_type, o.coupon, o.discount);
    db.prepare('DELETE FROM cart_items WHERE user_id=?').run(user.id);
    // The order is in, so any group link for this cart closes.
    db.prepare('DELETE FROM group_picks WHERE code IN (SELECT code FROM group_links WHERE user_id=?)').run(user.id);
    db.prepare('DELETE FROM group_links WHERE user_id=?').run(user.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return track(user, id);
}

function orderRow(user: User, orderId?: string): any {
  const o = orderId
    ? db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(orderId, user.id)
    : db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY placed_at DESC, rowid DESC').get(user.id);
  return o ?? fail('Order not found');
}

function orderOut(o: any) {
  const stages = STAGES[o.order_type as OrderType];
  const status: string = o.cancelled_at ? 'CANCELLED' : stages[Math.min(stages.length - 1, Math.floor((Date.now() - o.placed_at) / STAGE_MS))];
  const r = db.prepare('SELECT name FROM restaurants WHERE id=?').get(o.restaurant_id) as any;
  return {
    order_id: o.id as string, status, total: o.total as number, address: o.address as string, eta_minutes: o.eta_minutes as number,
    order_type: o.order_type as string, coupon: o.coupon as string | null, discount: o.discount as number,
    restaurant_name: r.name as string, placed_at: new Date(o.placed_at).toISOString(),
    items: JSON.parse(o.items) as { dish_id: string; name: string; quantity: number; price: number; line_total: number }[],
  };
}

export const track = (user: User, orderId?: string) => orderOut(orderRow(user, orderId));

export const orderHistory = (user: User) =>
  (db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY placed_at DESC, rowid DESC LIMIT 30').all(user.id) as any[]).map(orderOut);

/** The restaurant ordered from most, with what was ordered there last. */
export function usualOrder(user: User) {
  const past = orderHistory(user).filter((o) => o.status !== 'CANCELLED');
  const count = new Map<string, number>();
  for (const o of past) count.set(o.restaurant_name, (count.get(o.restaurant_name) ?? 0) + 1);
  // History is newest first, and the sort is stable, so ties go to the latest.
  const top = [...past].sort((a, b) => count.get(b.restaurant_name)! - count.get(a.restaurant_name)!)[0];
  return top ? { restaurant_name: top.restaurant_name, items: top.items, times: count.get(top.restaurant_name)! } : null;
}

export function cancel(user: User, orderId: string) {
  const o = track(user, orderId);
  if (o.status !== 'PLACED' && o.status !== 'ACCEPTED') fail(`Cannot cancel: the order is ${o.status}`);
  db.prepare('UPDATE orders SET cancelled_at=? WHERE id=? AND user_id=?').run(Date.now(), o.order_id, user.id);
  return track(user, orderId);
}

const MEALS: [number, string, string, RegExp][] = [
  [5, 'Good morning', 'Breakfast picks', /dosa|idli|vada|upma|paratha/i],
  [11, 'Good afternoon', 'Lunch picks', /biryani|rice|bowl|salad|khichdi|bhature|dal/i],
  [16, 'Good evening', 'Snack time', /puri|bhel|dabeli|pav|roll|vada/i],
  [19, 'Good evening', 'Dinner picks', /biryani|paneer|chicken|dal|curry|rice|rogan/i],
  [23, 'Still up?', 'Late night treats', /roll|brownie|jamun|rice|custard/i],
];

/** Suggestions for the time of day in India. */
export function suggestions(user: User) {
  const hour = Math.floor(((now().getTime() / 60_000 + 330) % 1440) / 60);
  const [, greeting, title, match] = [...MEALS].reverse().find(([from]) => hour >= from) ?? MEALS[MEALS.length - 1];
  return { greeting, title, dishes: popular(user, match).slice(0, 8) };
}

/** Offers, each marked usable or not for the current cart. */
export function offers(user: User, type: OrderType = 'delivery') {
  const subtotal = viewCart(user).total;
  return OFFERS.filter((o) => !o.until || now() <= new Date(o.until)).map((o) => {
    const res = discountFor(o.code, subtotal, type, firstOrder(user.id), now());
    return { code: o.code, title: o.title, detail: o.detail, ...('discount' in res ? { eligible: true, discount: res.discount } : { eligible: false, reason: res.reason }) };
  });
}

/** People's choice: most ordered first (totals only, nobody's identity), then best rated. */
export function popular(user: User, match?: RegExp) {
  const count = new Map<string, number>();
  for (const o of db.prepare('SELECT items FROM orders WHERE cancelled_at IS NULL').all() as any[])
    for (const i of JSON.parse(o.items)) count.set(i.dish_id, (count.get(i.dish_id) ?? 0) + i.quantity);
  const limits = limitsFor(user);
  const restaurants = new Map((db.prepare('SELECT * FROM restaurants WHERE city=?').all(user.city) as any[]).filter(isOpen).map((r) => [r.id, r]));
  const seen = new Set<string>();
  return (db.prepare('SELECT * FROM dishes').all() as unknown as Dish[])
    .filter((d) => restaurants.has(d.restaurant_id) && !violation(d, limits) && (!match || match.test(d.name)))
    .sort((a, b) => (count.get(b.id) ?? 0) - (count.get(a.id) ?? 0) || b.rating - a.rating || a.price - b.price)
    .filter((d) => { const name = d.name.split(' (')[0]; return !seen.has(name) && !!seen.add(name); })
    .slice(0, 12)
    .map((d) => {
      const r = restaurants.get(d.restaurant_id);
      return { ...dishOut(d, travelMinutes(user, r)), restaurant_name: r.name as string, times_ordered: count.get(d.id) ?? 0 };
    });
}
