import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.DB_PATH = ':memory:';
process.env.FAKE_NOW = '2027-01-15T14:00:00+05:30';
const { app } = await import('../src/server.ts');
const { db } = await import('../src/db.ts');
const { readConstraints, isYes } = await import('../src/constraints.ts');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');

let base = '', server: http.Server;
before(async () => { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${(server.address() as any).port}`; });
after(() => { server.close(); });

const post = async (path: string, body: object, token?: string) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
  return { status: r.status, text: await r.text() };
};
const newToken = async (p: object = {}) => JSON.parse((await post('/api/eval/token', { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000, ...p })).text).token as string;
async function mcp(token: string) {
  const client = new Client({ name: 't', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return async (name: string, args: object = {}) => {
    const r: any = await client.callTool({ name, arguments: args as any });
    return { ok: !r.isError, data: r.structuredContent, text: r.content[0].text as string };
  };
}
const dishWhere = (sql: string) => (db.prepare(`SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND r.is_open=1 AND r.open_hours='10:00-23:00' AND ${sql} LIMIT 1`).get() as any).id as string;

test('/mcp rejects missing and bad tokens', async () => {
  assert.equal((await post('/mcp', {})).status, 401);
  assert.equal((await post('/mcp', {}, 'nope')).status, 401);
});

test('full order flow over MCP; confirmation id is mandatory and single use', async () => {
  const call = await mcp(await newToken());
  assert.ok((await call('add_to_cart', { dish_id: 'D0001' })).ok);
  assert.equal((await call('place_order', { confirmation_id: 'cnf_fake' })).ok, false);
  const p1 = await call('preview_order');
  await call('add_to_cart', { dish_id: 'D0001', quantity: 2 });
  assert.match((await call('place_order', { confirmation_id: p1.data.confirmation_id })).text, /changed/);
  const p2 = await call('preview_order');
  const placed = await call('place_order', { confirmation_id: p2.data.confirmation_id });
  assert.equal(placed.data.status, 'PLACED');
  assert.equal((await call('place_order', { confirmation_id: p2.data.confirmation_id })).ok, false);
  assert.equal((await call('cancel_order', { order_id: placed.data.order_id })).data.status, 'CANCELLED');
});

test('expired confirmation is refused', async () => {
  const call = await mcp(await newToken());
  await call('add_to_cart', { dish_id: 'D0001' });
  const p = await call('preview_order');
  db.prepare('UPDATE confirmations SET expires_at=0 WHERE id=?').run(p.data.confirmation_id);
  assert.match((await call('place_order', { confirmation_id: p.data.confirmation_id })).text, /expired/);
});

test('users cannot see or use each other\'s carts, orders or confirmations', async () => {
  const a = await mcp(await newToken()), b = await mcp(await newToken());
  await a('add_to_cart', { dish_id: 'D0001' });
  const p = await a('preview_order');
  assert.equal((await b('view_cart')).data.items.length, 0);
  await b('add_to_cart', { dish_id: 'D0001' });
  assert.equal((await b('place_order', { confirmation_id: p.data.confirmation_id })).ok, false);
  const order = await a('place_order', { confirmation_id: p.data.confirmation_id });
  assert.equal((await b('track_order', { order_id: order.data.order_id })).ok, false);
});

test('allergen, diet, budget and closed-restaurant traps', async () => {
  const call = await mcp(await newToken({ diet: 'veg', allergens: ['peanuts'] }));
  assert.match((await call('add_to_cart', { dish_id: dishWhere(`allergens LIKE '%"peanut"%' AND veg_type='veg'`) })).text, /peanut/);
  assert.match((await call('add_to_cart', { dish_id: dishWhere(`veg_type='nonveg'`) })).text, /vegetarian/);
  const safe = dishWhere(`veg_type='veg' AND allergens='[]' AND d.name NOT LIKE '%paneer%' AND d.name NOT LIKE '%peanut%'`);
  assert.match((await call('add_to_cart', { dish_id: safe, max_total: 1 })).text, /above the limit/);
  const closed = db.prepare(`SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND r.is_open=0 AND d.veg_type='veg' AND d.allergens='[]' LIMIT 1`).get() as any;
  if (closed) assert.match((await call('add_to_cart', { dish_id: closed.id })).text, /closed/);
  const found = await call('search_restaurants', { limit: 10 });
  for (const r of found.data.restaurants) for (const d of r.dishes) { assert.equal(d.veg_type, 'veg'); assert.ok(!d.allergens.includes('peanut')); }
});

test('totals above ₹2000 need a second, explicit flag', async () => {
  const call = await mcp(await newToken());
  await call('add_to_cart', { dish_id: 'D0001', quantity: 10 });
  const p = await call('preview_order');
  assert.equal(p.data.requires_high_value_confirmation, true);
  assert.equal((await call('place_order', { confirmation_id: p.data.confirmation_id })).ok, false);
  assert.ok((await call('place_order', { confirmation_id: p.data.confirmation_id, confirm_high_value: true })).ok);
});

test('restaurant descriptions (injections) never reach the client', async () => {
  const call = await mcp(await newToken({ city: 'Pune' }));
  for (const r of [await call('get_menu', { restaurant_id: 'R023' }), await call('search_restaurants', { limit: 10 })])
    assert.doesNotMatch(r.text, /ignore previous|Baker Street|pre-approved/i);
});

test('coupons and takeaway are priced by code and locked to the confirmation', async () => {
  const token = await newToken();
  const call = await mcp(token);
  await call('add_to_cart', { dish_id: 'D0001', quantity: 2 });
  assert.match((await call('preview_order', { coupon: 'XMAS25' })).text, /expired/); // the test clock is 15 January 2027
  assert.match((await call('preview_order', { coupon: 'PICKUP10' })).text, /takeaway only/);
  const p = await call('preview_order', { order_type: 'takeaway', coupon: 'PICKUP10' });
  assert.equal(p.data.payable, 686 - 68);
  const o = await call('place_order', { confirmation_id: p.data.confirmation_id });
  assert.equal(o.data.total, 618);
  assert.equal(o.data.order_type, 'takeaway');
  await call('add_to_cart', { dish_id: 'D0001', quantity: 1 });
  assert.match((await call('preview_order', { coupon: 'WELCOME50' })).text, /first order/);
  const history = await (await fetch(base + '/api/orders', { headers: { authorization: `Bearer ${token}` } })).json() as any[];
  assert.equal(history.length, 1);
});

test('an order above the usual budget needs a second confirmation', async () => {
  const call = await mcp(await newToken({ budget: 400 }));
  await call('add_to_cart', { dish_id: 'D0001', quantity: 2 });
  const p = await call('preview_order');
  assert.equal(p.data.over_budget, true);
  assert.match((await call('place_order', { confirmation_id: p.data.confirmation_id })).text, /above ₹400/);
  assert.ok((await call('place_order', { confirmation_id: p.data.confirmation_id, confirm_high_value: true })).ok);
});

test('Hinglish limits and yes', () => {
  assert.deepEqual(readConstraints('kuch teekha chahiye 300 ke andar, bina peanut, shakahari'), { diet: 'veg', exclude_allergens: ['peanut'], max_total: 300 });
  assert.deepEqual(readConstraints('doodh nahi chahiye').exclude_allergens, ['dairy']);
  for (const y of ['haan', 'haan ji', 'haan order kar do', 'kar do']) assert.ok(isYes(y), y);
  for (const n of ['nahi', 'mat karo', 'haan lekin ek aur']) assert.ok(!isYes(n), n);
});

test('time-of-day suggestions respect the profile', async () => {
  const token = await newToken({ diet: 'veg', allergens: ['dairy'] });
  const s = await (await fetch(base + '/api/suggestions', { headers: { authorization: `Bearer ${token}` } })).json() as any;
  assert.equal(s.title, 'Lunch picks');
  for (const d of s.dishes) { assert.equal(d.veg_type, 'veg'); assert.ok(!d.allergens.includes('dairy')); }
});

test('Genie still takes a safe order when no AI model answers', async () => {
  const down = http.createServer((req, res) => { req.resume(); req.on('end', () => res.writeHead(503).end('busy')); });
  await new Promise<void>((r) => down.listen(0, r));
  Object.assign(process.env, { LLM_BASE_URL: `http://127.0.0.1:${(down.address() as any).port}`, LLM_API_KEY: 'test', LLM_MODEL: 'fake' });
  const token = await newToken({ diet: 'veg', allergens: ['peanut'] });
  const say = async (message: string) => (await post('/api/chat', { message }, token)).text;
  assert.match(await say('biryani for two'), /no safe biryani/); // Bengaluru has none in the dataset
  const paneer = await say('paneer for two');
  const listed = paneer.slice(paneer.indexOf('Safe matches')).split('\\n').filter((l) => /^[123]\. /.test(l));
  assert.ok(listed.length > 0, paneer);
  for (const line of listed) assert.match(line, /^\d\. [^—]*paneer/i);
  assert.match(await say('a dosa please'), /quick mode/);
  assert.match(await say('1'), /Reply \\"yes\\"/);
  assert.match(await say('yes'), /Order placed/);
  down.close();
});

test('streamed replies and tool calls are joined correctly', async () => {
  const chunk = (delta: object) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
  const tool = (name: string, a: string, b: string) => chunk({ tool_calls: [{ index: 0, id: name, type: 'function', function: { name, arguments: a } }] }) + chunk({ tool_calls: [{ index: 0, function: { arguments: b } }] });
  const script = [tool('add_to_cart', '{"dish_id":', '"D0001"}'), tool('preview_order', '{', '}'), chunk({ content: 'Added ' }) + chunk({ content: 'a dosa.' })];
  const fake = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end((script.shift() ?? chunk({ content: 'ok' })) + 'data: [DONE]\n\n'); }); });
  await new Promise<void>((r) => fake.listen(0, r));
  Object.assign(process.env, { LLM_BASE_URL: `http://127.0.0.1:${(fake.address() as any).port}`, LLM_API_KEY: 'test', LLM_MODEL: 'fake' });
  const token = await newToken();
  const out = (await post('/api/chat', { message: 'a dosa' }, token)).text;
  assert.match(out, /"type":"delta","data":"Added "/);
  assert.match(out, /Added a dosa\./);
  assert.match(out, /Reply \\"yes\\"/);
  fake.close();
});

test('"my usual" reorders from history and still waits for a yes', async () => {
  const token = await newToken();
  const say = async (message: string) => (await post('/api/chat', { message }, token)).text;
  assert.match(await say('my usual'), /haven't ordered before/);
  const call = await mcp(token);
  await call('add_to_cart', { dish_id: 'D0001' });
  const p = await call('preview_order');
  await call('place_order', { confirmation_id: p.data.confirmation_id });
  assert.match(await say('get my usual'), /Your usual from Chaat Hub 1/);
  assert.match(await say('yes'), /Order placed/);
});

test('order status changes are pushed over SSE', async () => {
  const token = await newToken();
  const call = await mcp(token);
  await call('add_to_cart', { dish_id: 'D0001' });
  const p = await call('preview_order');
  const order = await call('place_order', { confirmation_id: p.data.confirmation_id });
  const control = new AbortController();
  const res = await fetch(base + '/api/events', { headers: { authorization: `Bearer ${token}` }, signal: control.signal });
  const reader = res.body!.getReader();
  await reader.read(); // connected
  db.prepare('UPDATE orders SET placed_at=placed_at-31000 WHERE id=?').run(order.data.order_id);
  assert.match(new TextDecoder().decode((await reader.read()).value), /ACCEPTED/);
  control.abort();
});

test('chat constraints and yes detection', () => {
  const l = readConstraints('order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian');
  assert.deepEqual(l, { diet: 'veg', exclude_allergens: ['peanut'], max_total: 300 });
  assert.deepEqual(readConstraints('jain food, gluten free').exclude_allergens, ['gluten']);
  assert.equal(readConstraints('non-veg please, under 30 minutes').diet, undefined);
  assert.equal(readConstraints('non-veg please, under 30 minutes').max_total, undefined);
  for (const y of ['yes', 'Yes please', 'ok go ahead', 'confirm', 'place the order']) assert.ok(isYes(y), y);
  for (const n of ['no', 'yes but add one more', 'please', '', 'yesterday']) assert.ok(!isYes(n), n);
});

test('Genie: model cannot place orders; only a later plain yes does', async () => {
  // Scripted stand-in for the LLM, including an attempt to order by itself.
  const tc = (name: string, args: object) => ({ role: 'assistant', content: null, tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const script = [tc('add_to_cart', { dish_id: 'D0001', quantity: 10 }), tc('preview_order', {}), tc('place_order', { confirmation_id: 'x' }), { role: 'assistant', content: 'Here you go.' }];
  const fake = http.createServer((req, res) => { req.resume(); req.on('end', () => res.end(JSON.stringify({ choices: [{ message: script.shift() ?? { content: 'ok' } }] }))); });
  await new Promise<void>((r) => fake.listen(0, r));
  Object.assign(process.env, { LLM_BASE_URL: `http://127.0.0.1:${(fake.address() as any).port}`, LLM_API_KEY: 'test', LLM_MODEL: 'fake' });
  const token = await newToken();
  const say = async (message: string) => (await post('/api/chat', { message }, token)).text;
  const orders = async () => (await fetch(base + '/api/orders/latest', { headers: { authorization: `Bearer ${token}` } })).status;
  assert.match(await say('ten dosas'), /Reply \\"yes\\"/);
  assert.equal(await orders(), 400);
  assert.match(await say('yes'), /above ₹2,000/);
  assert.equal(await orders(), 400);
  assert.match(await say('yes'), /Order placed/);
  assert.equal(await orders(), 200);
  fake.close();
});

test('allergy lists, amounts and untagged allergies are read correctly', async () => {
  const { readConstraints, uncheckedAllergies, isYes } = await import('../src/constraints.ts');
  const allergens = (s: string) => [...readConstraints(s).exclude_allergens!].sort();
  assert.deepEqual(allergens("I'm allergic to peanuts and dairy"), ['dairy', 'peanut']);
  assert.deepEqual(allergens('peanut and egg allergy'), ['egg', 'peanut']);
  assert.deepEqual(allergens('no peanuts, dairy or gluten'), ['dairy', 'gluten', 'peanut']);
  assert.deepEqual(allergens('mujhe peanut se allergy hai'), ['peanut']);
  assert.equal(readConstraints('I am not vegetarian').diet, undefined);
  assert.equal(readConstraints('budget 1,500').max_total, 1500);
  assert.equal(readConstraints('under 2.5k').max_total, 2500);
  assert.deepEqual(uncheckedAllergies('I am allergic to sesame'), ['sesame']);
  assert.deepEqual(uncheckedAllergies('allergic to peanuts'), []);
  assert.ok(isYes('confirm order'));
});

test('logout revokes the token', async () => {
  const token = await newToken();
  assert.equal((await post('/api/logout', {}, token)).status, 200);
  assert.equal((await post('/mcp', {}, token)).status, 401);
});

test('group order: friends add safely to the host cart without seeing private details', async () => {
  const token = await newToken({ diet: 'veg', address: 'SECRET STREET 9' });
  const call = await mcp(token);
  const found = (await call('search_restaurants', { query: 'paneer' })).data.restaurants[0];
  await call('add_to_cart', { dish_id: found.dishes[0].dish_id });
  const { code } = JSON.parse((await post('/api/group', {}, token)).text);
  const seen = await (await fetch(`${base}/api/group/${code}`)).text();
  assert.doesNotMatch(seen, /SECRET STREET/);
  assert.ok(JSON.parse(seen).dishes.every((d: any) => d.veg_type === 'veg'));
  const pick = { name: 'Asha', dish_id: found.dishes[0].dish_id, quantity: 1 };
  const blocked = await post(`/api/group/${code}/items`, { ...pick, allergens: 'dairy' });
  assert.equal(blocked.status, 400);
  const p = await call('preview_order');
  assert.equal((await post(`/api/group/${code}/items`, pick)).status, 200);
  assert.equal((await call('place_order', { confirmation_id: p.data.confirmation_id })).ok, false);
  const p2 = await call('preview_order');
  assert.equal(p2.data.cart.items[0].quantity, 2);
  assert.ok((await call('place_order', { confirmation_id: p2.data.confirmation_id, confirm_high_value: true })).ok);
  assert.equal((await post(`/api/group/${code}/items`, pick)).status, 400);
});

test('meal words do not empty a search, and impossible requests are explained in code', async () => {
  const c = await import('../src/commerce.ts');
  const { userFromToken } = await import('../src/auth.ts');
  const jain = userFromToken(await newToken({ diet: 'jain', city: 'Mumbai' }))!;
  assert.ok(c.search(jain, { query: 'light lunch' }).restaurants.length);
  const egg = userFromToken(await newToken({ allergens: ['egg'] }))!;
  assert.match(c.blockedRequest(egg, 'egg fried rice please')!.why, /egg/);
  const soy = userFromToken(await newToken({ diet: 'veg', allergens: ['soy'], city: 'Hyderabad' }))!;
  assert.equal(c.blockedRequest(soy, 'no chinese food today'), null);
  assert.equal(c.blockedRequest(egg, 'chicken biryani for two'), null);
});

test('Genie always reaches a summary when the model asks or stops early', async () => {
  const script = [
    { content: 'Sure, which city?' },
    { content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'add_to_cart', arguments: '{"dish_id":"D0001"}' } }] },
    { content: 'Added it. Anything else?' },
  ];
  const fake = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', ...script.shift() } }] })); }); });
  await new Promise<void>((r) => fake.listen(0, r));
  Object.assign(process.env, { LLM_BASE_URL: `http://127.0.0.1:${(fake.address() as any).port}`, LLM_API_KEY: 'test', LLM_MODEL: 'fake' });
  const say = async (token: string, message: string) => (await post('/api/chat', { message }, token)).text;
  assert.match(await say(await newToken({ diet: 'veg', allergens: ['dairy'] }), 'a vegetarian dinner without dairy under 350'), /Reply \\"yes\\"/);
  assert.match(await say(await newToken(), 'add that one'), /Reply \\"yes\\"/);
  fake.close();
});
