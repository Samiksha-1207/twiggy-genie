import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { db } from './db.ts';
import { DIETS, normaliseAllergens } from './safety.ts';
import { z } from 'zod';

export interface User { id: number; email: string | null; diet: (typeof DIETS)[number]; allergens: string[]; budget: number; city: string; address: string; lat: number; lng: number }

export const Profile = z.object({
  diet: z.enum(DIETS),
  allergens: z.array(z.string()).default([]),
  city: z.string(),
  budget: z.number().int().positive().default(500),
  address: z.string().max(200).optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
});

function resolve(input: unknown) {
  const p = Profile.parse(input);
  const c = db.prepare('SELECT city, AVG(lat) lat, AVG(lng) lng FROM restaurants WHERE lower(city)=lower(?) GROUP BY city').get(p.city) as any;
  if (!c) throw new Error(`We don't deliver in "${p.city}"`);
  return [p.diet, JSON.stringify(normaliseAllergens(p.allergens)), p.budget, c.city as string,
    p.address || `Central ${c.city}`, p.lat ?? c.lat, p.lng ?? c.lng] as const;
}

export function createUser(profile: unknown, email: string | null = null, password?: string): number {
  let hash: string | null = null;
  if (password) {
    const salt = randomBytes(16);
    hash = `${salt.toString('hex')}:${scryptSync(password, salt, 32).toString('hex')}`;
  }
  return Number(db.prepare('INSERT INTO users(email,password_hash,diet,allergens,budget,city,address,lat,lng) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(email, hash, ...resolve(profile)).lastInsertRowid);
}

export function updateProfile(userId: number, profile: unknown) {
  db.prepare('UPDATE users SET diet=?,allergens=?,budget=?,city=?,address=?,lat=?,lng=? WHERE id=?').run(...resolve(profile), userId);
}

export function checkPassword(email: string, password: string): number | null {
  const u = db.prepare('SELECT id, password_hash h FROM users WHERE email=?').get(email) as any;
  if (!u?.h) return null;
  const [salt, key] = u.h.split(':');
  return timingSafeEqual(Buffer.from(key, 'hex'), scryptSync(password, Buffer.from(salt, 'hex'), 32)) ? u.id : null;
}

const sha = (t: string) => createHash('sha256').update(t).digest('hex');

export function issueToken(userId: number): string {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO tokens VALUES(?,?,?)').run(sha(token), userId, Date.now() + 7 * 864e5);
  return token;
}

export const revokeToken = (token: string) => { db.prepare('DELETE FROM tokens WHERE hash=?').run(sha(token)); };

export function userById(id: number): User {
  const { password_hash, ...u } = db.prepare('SELECT * FROM users WHERE id=?').get(id) as any;
  return { ...u, allergens: JSON.parse(u.allergens) };
}

export function userFromToken(token: string | undefined): User | null {
  if (!token) return null;
  const u = db.prepare('SELECT u.* FROM users u JOIN tokens t ON t.user_id=u.id WHERE t.hash=? AND t.expires_at>?').get(sha(token), Date.now()) as any;
  if (!u) return null;
  const { password_hash, ...rest } = u;
  return { ...rest, allergens: JSON.parse(u.allergens) };
}

export const bearer = (header?: string) => header?.match(/^Bearer (.+)$/i)?.[1];
