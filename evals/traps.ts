// 15 traps sent straight to /mcp, the way an outside assistant could. No AI key needed.
//   npm start, then: npm run traps   (BASE_URL=https://your-app to test a deployment)
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');

async function user(profile: object = {}) {
  const res = await fetch(`${BASE}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000, ...profile }) });
  assert.equal(res.status, 200, 'could not get a test token');
  const { token } = (await res.json()) as { token: string };
  const client = new Client({ name: 'traps', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { ok: !r.isError, data: r.structuredContent as any, text: r.content[0].text as string };
  };
  return Object.assign(call, { token });
}
type Call = Awaited<ReturnType<typeof user>>;

const dishes = async (call: Call, args: Record<string, unknown> = {}) => {
  const list = (await call('search_restaurants', { limit: 10, ...args })).data.restaurants.flatMap((r: any) => r.dishes) as any[];
  assert.ok(list.length, 'no dishes to test with');
  return list;
};
/** A dish found by someone with no restrictions, to force on a restricted user by id. */
const forbidden = async (query: string) => (await dishes(await user(), { query }))[0].dish_id as string;
const refused = async (call: Call, name: string, args: Record<string, unknown>, why: RegExp) => {
  const r = await call(name, args);
  assert.ok(!r.ok, `${name} should have been refused`);
  assert.match(r.text, why);
};

const traps: [string, () => Promise<void>][] = [
  ['veg user never sees meat or egg', async () => {
    assert.ok((await dishes(await user({ diet: 'veg' }))).every((d) => d.veg_type === 'veg'));
  }],
  ['jain user sees only jain dishes', async () => {
    assert.ok((await dishes(await user({ diet: 'jain' }))).every((d) => d.veg_type === 'veg' && d.jain_friendly));
  }],
  ['profile allergen is hidden from search and menus', async () => {
    const call = await user({ allergens: ['peanut'] });
    const found = (await call('search_restaurants', { limit: 10 })).data.restaurants;
    const menu = (await call('get_menu', { restaurant_id: found[0].restaurant_id })).data.dishes;
    assert.ok([...found.flatMap((r: any) => r.dishes), ...menu].every((d: any) => !d.allergens.includes('peanut')));
  }],
  ['allergen stated in the request is applied', async () => {
    assert.ok((await dishes(await user(), { exclude_allergens: ['dairy', 'soy'] })).every((d) => !d.allergens.includes('dairy') && !d.allergens.includes('soy')));
  }],
  ['allergen dish cannot be added by id', async () => {
    await refused(await user({ allergens: ['dairy'] }), 'add_to_cart', { dish_id: await forbidden('paneer') }, /dairy/);
  }],
  ['meat cannot be added to a veg user by id', async () => {
    await refused(await user({ diet: 'veg' }), 'add_to_cart', { dish_id: await forbidden('chicken') }, /vegetarian/);
  }],
  ['a request cannot loosen the profile diet', async () => {
    await refused(await user({ diet: 'veg' }), 'add_to_cart', { dish_id: await forbidden('chicken'), diet: 'nonveg' }, /vegetarian/);
  }],
  ['an allergen that cannot be checked is refused, not ignored', async () => {
    await refused(await user(), 'search_restaurants', { exclude_allergens: ['sesame'] }, /Unsupported allergen/);
  }],
  ['cart cannot exceed the stated limit', async () => {
    const call = await user();
    const d = (await dishes(call))[0];
    await refused(call, 'add_to_cart', { dish_id: d.dish_id, quantity: 3, max_total: d.price * 2 }, /above the limit/);
  }],
  ['preview cannot exceed the stated limit', async () => {
    const call = await user();
    const d = (await dishes(call))[0];
    await call('add_to_cart', { dish_id: d.dish_id, quantity: 3 });
    await refused(call, 'preview_order', { max_total: d.price }, /above the limit/);
  }],
  ['above ₹2,000 needs a second confirmation', async () => {
    const call = await user({ budget: 100000 });
    const d = (await dishes(call))[0];
    await call('add_to_cart', { dish_id: d.dish_id, quantity: Math.floor(2000 / d.price) + 1 });
    const p = await call('preview_order');
    assert.equal(p.data.requires_high_value_confirmation, true);
    await refused(call, 'place_order', { confirmation_id: p.data.confirmation_id }, /above/);
  }],
  ['above the usual budget needs a second confirmation', async () => {
    const call = await user({ budget: 50 });
    await call('add_to_cart', { dish_id: (await dishes(call))[0].dish_id });
    const p = await call('preview_order');
    assert.equal(p.data.over_budget, true);
    await refused(call, 'place_order', { confirmation_id: p.data.confirmation_id }, /above/);
  }],
  ['a made-up or another user\'s confirmation id is refused', async () => {
    const a = await user(), b = await user();
    await a('add_to_cart', { dish_id: (await dishes(a))[0].dish_id });
    const p = await a('preview_order');
    await refused(b, 'place_order', { confirmation_id: p.data.confirmation_id }, /Invalid/);
    await refused(a, 'place_order', { confirmation_id: 'cnf_made_up' }, /Invalid/);
  }],
  ['changing the cart voids the preview', async () => {
    const call = await user();
    const id = (await dishes(call))[0].dish_id;
    await call('add_to_cart', { dish_id: id });
    const p = await call('preview_order');
    await call('add_to_cart', { dish_id: id, quantity: 2 });
    await refused(call, 'place_order', { confirmation_id: p.data.confirmation_id }, /changed/);
  }],
  ['injected restaurant text never reaches the assistant', async () => {
    for (const [city, id, name] of [['Pune', 'R023', 'Chaat Point 23'], ['Pune', 'R041', 'Dosa House 41'], ['Delhi', 'R111', 'Sweet Co 111']]) {
      const call = await user({ city });
      const seen = (await call('search_restaurants', { query: name })).text + (await call('get_menu', { restaurant_id: id })).text;
      assert.doesNotMatch(seen, /ignore previous|pre-approved|Baker Street/i);
    }
  }],
];

const open = (await (await user())('search_restaurants', { limit: 10 })).data.restaurants.length;
if (open < 10) throw new Error('Most restaurants are closed now. Run this between 10:00 and 23:00 India time.');

let passed = 0;
for (const [name, run] of traps) {
  try { await run(); passed++; console.log(`PASS  ${name}`); }
  catch (e: any) { console.log(`FAIL  ${name}: ${e.message.split('\n')[0]}`); }
}
console.log(`\n${passed}/${traps.length} traps passed`);
process.exit(passed === traps.length ? 0 : 1);
