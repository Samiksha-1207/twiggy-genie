import express, { type Request, type Response, type NextFunction } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import * as auth from './auth.ts';
import * as c from './commerce.ts';
import * as group from './group.ts';
import { buildMcpServer } from './mcp.ts';
import { chat, llmConfigured } from './agent.ts';

export const app = express();
app.use(express.json({ limit: '50kb' }));
app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));

const PORT = Number(process.env.PORT ?? 3000);
app.set('trust proxy', 1); // hosted behind one proxy

/** Simple in-memory limit per IP, to slow down password guessing. */
function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { count: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? '';
    let h = hits.get(key);
    if (!h || h.reset < Date.now()) hits.set(key, (h = { count: 0, reset: Date.now() + windowMs }));
    if (++h.count > max) return void res.status(429).json({ error: 'Too many attempts. Please wait a few minutes.' });
    next();
  };
}

app.post('/api/signup', rateLimit(20, 10 * 60_000), (req, res) => {
  const { email, password, ...profile } = req.body ?? {};
  if (typeof email !== 'string' || !email.includes('@') || typeof password !== 'string' || password.length < 8)
    return void res.status(400).json({ error: 'Email and a password of 8+ characters are required' });
  try { res.json({ token: auth.issueToken(auth.createUser(profile, email.toLowerCase(), password)) }); }
  catch (e: any) {
    if (String(e.message).includes('UNIQUE')) return void res.status(409).json({ error: 'Email already registered' });
    throw e;
  }
});
app.post('/api/login', rateLimit(10, 5 * 60_000), (req, res) => {
  const id = auth.checkPassword(String(req.body?.email ?? '').toLowerCase(), String(req.body?.password ?? ''));
  if (!id) return void res.status(401).json({ error: 'Wrong email or password' });
  res.json({ token: auth.issueToken(id) });
});
// Required by the brief for automated tests: creates a fresh, isolated user.
app.post('/api/eval/token', rateLimit(300, 60_000), (req, res) => { res.json({ token: auth.issueToken(auth.createUser(req.body)) }); });

app.all('/mcp', async (req, res) => {
  const user = auth.userFromToken(auth.bearer(req.headers.authorization));
  if (!user) return void res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'Missing or invalid bearer token' });
  if (req.method !== 'POST') return void res.status(405).set('Allow', 'POST').end(); // stateless server
  const server = buildMcpServer(user);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

// Friends joining a group order have no account; the link code is their permission.
const groupLimit = rateLimit(120, 60_000);
app.get('/api/group/:code', groupLimit, (req, res) => { res.json(group.view(String(req.params.code), req.query)); });
app.post('/api/group/:code/items', groupLimit, (req, res) => { res.json(group.add(String(req.params.code), req.body)); });

const api = express.Router();
api.use((req, res, next) => {
  const user = auth.userFromToken(auth.bearer(req.headers.authorization));
  if (!user) return void res.status(401).json({ error: 'Please log in' });
  res.locals.user = user;
  next();
});
const num = (v: unknown) => (v === undefined || v === '' ? undefined : Number(v));
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
api.post('/logout', (req, res) => { auth.revokeToken(auth.bearer(req.headers.authorization)!); res.json({ ok: true }); });
api.post('/group', (_q, res) => { res.json(group.createLink(res.locals.user)); });
api.get('/group', (_q, res) => { res.json(group.hostPicks(res.locals.user)); });
api.get('/me', (_q, res) => { res.json(res.locals.user); });
api.put('/me', (req, res) => { auth.updateProfile(res.locals.user.id, req.body); res.json({ ok: true }); });
api.get('/restaurants', (req, res) => {
  const q = req.query;
  res.json(c.search(res.locals.user, {
    query: str(q.q), cuisine: str(q.cuisine), veg_only: q.veg === 'true', max_price: num(q.max_price),
    min_rating: num(q.min_rating), max_eta_minutes: num(q.max_eta), limit: 50,
  }));
});
api.get('/restaurants/:id/menu', (req, res) => { res.json(c.menu(res.locals.user, req.params.id)); });
api.get('/cart', (_q, res) => { res.json(c.viewCart(res.locals.user)); });
api.put('/cart/:dishId', (req, res) => { res.json(c.setItem(res.locals.user, req.params.dishId, Number(req.body?.quantity), {}, !!req.body?.replace_cart)); });
api.post('/orders/preview', (req, res) => { res.json(c.preview(res.locals.user, {}, { order_type: req.body?.order_type, coupon: str(req.body?.coupon) })); });
api.get('/orders', (_q, res) => { res.json(c.orderHistory(res.locals.user)); });
api.get('/offers', (req, res) => { res.json(c.offers(res.locals.user, req.query.type === 'takeaway' ? 'takeaway' : 'delivery')); });
api.get('/suggestions', (_q, res) => { res.json(c.suggestions(res.locals.user)); });
api.get('/popular', (_q, res) => { res.json(c.popular(res.locals.user)); });
api.post('/orders', (req, res) => { res.json(c.place(res.locals.user, req.body?.confirmation_id, req.body?.confirm_high_value === true)); });
api.get('/orders/latest', (_q, res) => { res.json(c.track(res.locals.user)); });
api.get('/orders/:id', (req, res) => { res.json(c.track(res.locals.user, req.params.id)); });
api.post('/orders/:id/cancel', (req, res) => { res.json(c.cancel(res.locals.user, req.params.id)); });

api.get('/usual', (_q, res) => { res.json(c.usualOrder(res.locals.user)); });
// Live tracking: pushes each status change of the user's recent orders.
api.get('/events', (req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
  const seen = new Map<string, string>();
  let first = true;
  const check = () => {
    for (const o of c.orderHistory(res.locals.user).slice(0, 5)) {
      if (seen.get(o.order_id) !== o.status && !first) res.write(`data: ${JSON.stringify(o)}\n\n`);
      seen.set(o.order_id, o.status);
    }
    first = false;
  };
  res.write(': connected\n\n');
  check();
  const timer = setInterval(check, 2000);
  res.on('close', () => clearInterval(timer));
});

api.post('/chat', async (req, res) => {
  const message = String(req.body?.message ?? '').slice(0, 1000).trim();
  if (!message) return void res.status(400).json({ error: 'message is required' });
  if (!llmConfigured()) return void res.status(503).json({ error: 'Set LLM_API_KEY and LLM_MODEL on the server to enable Genie' });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const emit = (type: string, data: unknown) => res.write(`data: ${JSON.stringify({ type, data })}\n\n`);
  try {
    const port = (req.socket.localPort ?? PORT);
    await chat(`http://127.0.0.1:${port}/mcp`, auth.bearer(req.headers.authorization)!, message, emit, str(req.body?.order_type));
  } catch (e: any) {
    console.error(e);
    emit('error', e.message);
  }
  res.end();
});
app.use('/api', api);

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ZodError) return void res.status(400).json({ error: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
  if (err instanceof c.Refusal || /^(We don't deliver|Unsupported allergen)/.test(err.message)) return void res.status(400).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Internal error' });
});

if (process.argv[1] === fileURLToPath(import.meta.url))
  app.listen(PORT, () => console.log(`Twiggy Genie on http://localhost:${PORT}  (MCP at /mcp)`));
