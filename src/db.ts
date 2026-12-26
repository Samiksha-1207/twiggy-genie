import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export const db = new DatabaseSync(process.env.DB_PATH ?? 'twiggy.db');

db.exec(`
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, email TEXT UNIQUE, password_hash TEXT,
  diet TEXT NOT NULL, allergens TEXT NOT NULL, budget INTEGER NOT NULL,
  city TEXT NOT NULL, address TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL);
CREATE TABLE IF NOT EXISTS tokens(hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS restaurants(
  id TEXT PRIMARY KEY, name TEXT, city TEXT, cuisine TEXT, description TEXT,
  lat REAL, lng REAL, rating REAL, open_hours TEXT, is_open INTEGER, price_band INTEGER);
CREATE TABLE IF NOT EXISTS dishes(
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT, veg_type TEXT,
  jain_friendly INTEGER, spice_level INTEGER, allergens TEXT, price INTEGER, prep_minutes INTEGER, rating REAL);
CREATE TABLE IF NOT EXISTS cart_items(
  user_id INTEGER NOT NULL REFERENCES users(id), dish_id TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL, PRIMARY KEY(user_id, dish_id));
CREATE TABLE IF NOT EXISTS confirmations(
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), cart_hash TEXT NOT NULL,
  total INTEGER NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS orders(
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), restaurant_id TEXT NOT NULL,
  items TEXT NOT NULL, total INTEGER NOT NULL, address TEXT NOT NULL, eta_minutes INTEGER NOT NULL,
  placed_at INTEGER NOT NULL, cancelled_at INTEGER);
CREATE TABLE IF NOT EXISTS group_links(code TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), restaurant_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS group_picks(code TEXT NOT NULL, name TEXT NOT NULL, dish TEXT NOT NULL, quantity INTEGER NOT NULL);
`);

// Adds newer columns to a database created by an earlier version.
for (const [table, column] of [
  ['confirmations', "order_type TEXT NOT NULL DEFAULT 'delivery'"], ['confirmations', 'coupon TEXT'], ['confirmations', 'budget_limit INTEGER'],
  ['orders', "order_type TEXT NOT NULL DEFAULT 'delivery'"], ['orders', 'coupon TEXT'], ['orders', 'discount INTEGER NOT NULL DEFAULT 0'],
]) {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`); }
  catch (e: any) { if (!/duplicate column/.test(e.message)) throw e; }
}

const load = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url), 'utf8'));

export function seed() {
  if ((db.prepare('SELECT COUNT(*) n FROM restaurants').get() as any).n) return;
  const r = db.prepare('INSERT INTO restaurants VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  const d = db.prepare('INSERT INTO dishes VALUES(?,?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  for (const x of load('restaurants.json'))
    r.run(x.id, x.name, x.city, x.cuisine, x.description, x.lat, x.lng, x.rating, x.open_hours, x.is_open ? 1 : 0, x.price_band);
  for (const x of load('dishes.json'))
    d.run(x.id, x.restaurant_id, x.name, x.veg_type, x.jain_friendly ? 1 : 0, x.spice_level, JSON.stringify(x.allergens), x.price, x.prep_minutes, x.rating);
  db.exec('COMMIT');
}
seed();
