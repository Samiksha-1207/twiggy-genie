// Group orders: friends add dishes to the host's cart from a shared link.
// The cart, the address, the approval and the order all stay with the host.
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { db } from './db.ts';
import { userById, type User } from './auth.ts';
import * as c from './commerce.ts';
import { DIETS } from './safety.ts';

const LIFETIME = 2 * 60 * 60_000;
const MAX_ITEMS = 30;
const fail = (m: string): never => { throw new c.Refusal(m); };

const Wishes = z.object({ diet: z.enum(DIETS).optional(), allergens: z.string().max(200).optional() });
/** A friend's own diet and allergies, added on top of the host's. */
function wishes(input: unknown): c.Extra {
  const w = Wishes.parse(input);
  return { diet: w.diet, exclude_allergens: (w.allergens ?? '').split(',').map((a) => a.trim()).filter(Boolean) };
}
const Pick = z.object({ name: z.string().trim().min(1).max(30), dish_id: z.string().max(20), quantity: z.number().int().min(1).max(5) });

export function createLink(host: User) {
  const cart = c.viewCart(host);
  if (!cart.restaurant_id) fail('Add one dish first, so your friends know which restaurant to order from');
  db.prepare('DELETE FROM group_picks WHERE code IN (SELECT code FROM group_links WHERE user_id=?)').run(host.id);
  db.prepare('DELETE FROM group_links WHERE user_id=?').run(host.id);
  const code = randomBytes(12).toString('base64url');
  db.prepare('INSERT INTO group_links VALUES(?,?,?,?)').run(code, host.id, cart.restaurant_id, Date.now() + LIFETIME);
  return { code };
}

const picks = (code: string) =>
  db.prepare('SELECT name, dish, quantity FROM group_picks WHERE code=? ORDER BY rowid').all(code) as unknown as { name: string; dish: string; quantity: number }[];

export function hostPicks(host: User) {
  const link = db.prepare('SELECT code FROM group_links WHERE user_id=?').get(host.id) as any;
  return link ? picks(link.code) : [];
}

function open(code: string) {
  const link = db.prepare('SELECT * FROM group_links WHERE code=? AND expires_at>?').get(code, Date.now()) as any;
  if (!link) fail('This group order link has closed. Ask your friend for a new one');
  return { link, host: userById(link.user_id) };
}

/** What a friend may see: the menu and the items. Never the host's email or address. */
export function view(code: string, query: unknown) {
  const { link, host } = open(code);
  const menu = c.menu(host, link.restaurant_id, wishes(query));
  const cart = c.viewCart(host);
  const items = cart.restaurant_id === link.restaurant_id ? cart.items : [];
  return {
    restaurant: { name: menu.restaurant.name, is_open: menu.restaurant.is_open },
    dishes: menu.dishes.map(({ dish_id, name, price, veg_type, allergens }) => ({ dish_id, name, price, veg_type, allergens })),
    items: items.map((i) => ({ name: i.name, quantity: i.quantity, line_total: i.line_total })),
    total: items.reduce((s, i) => s + i.line_total, 0),
    picks: picks(code),
  };
}

export function add(code: string, body: unknown) {
  const { link, host } = open(code);
  const pick = Pick.parse(body);
  const dish = db.prepare('SELECT name, restaurant_id FROM dishes WHERE id=?').get(pick.dish_id) as any;
  if (!dish || dish.restaurant_id !== link.restaurant_id) fail('That dish is not on this menu');
  const cart = c.viewCart(host);
  if (cart.restaurant_id && cart.restaurant_id !== link.restaurant_id) fail('The host changed restaurants. Ask for a new link');
  if (cart.items.reduce((s, i) => s + i.quantity, pick.quantity) > MAX_ITEMS) fail(`A group order can have at most ${MAX_ITEMS} items`);
  const have = cart.items.find((i) => i.dish_id === pick.dish_id)?.quantity ?? 0;
  c.setItem(host, pick.dish_id, have + pick.quantity, wishes(body));
  db.prepare('INSERT INTO group_picks VALUES(?,?,?,?)').run(code, pick.name, dish.name, pick.quantity);
  return view(code, body);
}
