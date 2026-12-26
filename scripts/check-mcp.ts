// Checks a running server the way an outside MCP client would:
//   npm run check -- https://your-app.example.com
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = (process.argv[2] ?? 'http://localhost:3000').replace(/\/$/, '');
const res = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 2000 }) });
if (!res.ok) throw new Error(`Token request failed: ${res.status} ${await res.text()}`);
const { token } = (await res.json()) as { token: string };

const client = new Client({ name: 'check', version: '1' });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r: any = await client.callTool({ name, arguments: args });
  console.log(`${r.isError ? 'x' : 'ok'}  ${name}${r.isError ? ': ' + r.content[0].text : ''}`);
  return r.structuredContent;
};
console.log('Tools:', (await client.listTools()).tools.map((t) => t.name).join(', '));
const found = await call('search_restaurants', { limit: 1 });
if (!found?.restaurants.length) console.log('No restaurant is open right now, so ordering was not checked.');
else {
  await call('add_to_cart', { dish_id: found.restaurants[0].dishes[0].dish_id });
  const p = await call('preview_order');
  const order = await call('place_order', { confirmation_id: p.confirmation_id });
  if (order) await call('cancel_order', { order_id: order.order_id });
}
await client.close();
console.log(`\nMCP address: ${base}/mcp\nTest token:  ${token}`);
