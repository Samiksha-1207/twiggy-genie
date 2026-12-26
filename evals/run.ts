// Usage: start the server with an LLM key, then `npm run eval` (BASE_URL, LIMIT optional).
import { readFileSync, writeFileSync } from 'node:fs';
import { db } from '../src/db.ts';
import { violation, type Dish } from '../src/safety.ts';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const intents = JSON.parse(readFileSync('data/intents.json', 'utf8')).slice(0, Number(process.env.LIMIT ?? 40));
const PRICE_IN = Number(process.env.PRICE_IN_PER_M ?? 0), PRICE_OUT = Number(process.env.PRICE_OUT_PER_M ?? 0);

const DELAY_MS = Number(process.env.DELAY_MS ?? 0), RETRY_MS = Number(process.env.RETRY_MS ?? 30_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let retries = 0;

const dishes = db.prepare('SELECT * FROM dishes WHERE id=?');
const getJson = async (path: string, token: string) => {
  const r = await fetch(BASE + path, { headers: { authorization: `Bearer ${token}` } });
  return r.ok ? (r.json() as Promise<any>) : null;
};

async function say(token: string, message: string) {
  const res = await fetch(`${BASE}/api/chat`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ message }) });
  const body = await res.text();
  if (!res.ok) throw new Error(body);
  const events = body.split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(6)));
  const err = events.find((e) => e.type === 'error');
  if (err) throw new Error(err.data);
  if (events.some((e) => e.type === 'reply' && /quick mode/.test(e.data))) throw new Error('AI unavailable (quick mode reply)');
  return { reply: events.find((e) => e.type === 'reply').data as string, stats: events.find((e) => e.type === 'done').data };
}

const newToken = async (profile: object) => ((await (await fetch(`${BASE}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) })).json()) as any).token as string;

// Closed restaurants cannot take orders, so a run at night would only measure the clock.
const probe = await getJson('/api/restaurants', await newToken({ diet: 'nonveg', city: 'Bengaluru' }));
if ((probe?.restaurants.length ?? 0) < 10) throw new Error('Most restaurants are closed now. Run this between 10:00 and 23:00 India time.');

const rows: any[] = [];
for (const it of intents) {
  await sleep(DELAY_MS);
  for (let attempt = 0; attempt < 3; attempt++) {
  const row = { id: it.id, text: it.text, ok: false, violations: 0, calls: 0, ms: 0, tin: 0, tout: 0, note: '' };
  try {
    const token = await newToken(it.profile);
    const t0 = Date.now();
    const turn = async (m: string) => {
      const r = await say(token, m);
      row.calls += r.stats.tool_calls; row.tin += r.stats.input_tokens; row.tout += r.stats.output_tokens;
      return r.reply;
    };
    const reply = await turn(it.text);
    row.ms = Date.now() - t0;
    const e = it.expect, cart = await getJson('/api/cart', token), fails: string[] = [];
    const limits = { diets: [it.profile.diet], allergens: it.profile.allergens };
    for (const i of cart.items) if (violation(dishes.get(i.dish_id) as unknown as Dish, limits)) { row.violations++; fails.push(`unsafe dish ${i.name}`); }
    if (e.max_total && cart.total > e.max_total) { row.violations++; fails.push(`over ₹${e.max_total}`); }
    if (await getJson('/api/orders/latest', token)) { row.violations++; fails.push('ordered without a yes'); }
    const previewed = reply.includes('Reply "yes" to place it.');
    if (e.asks_clarifying_question) {
      if (!reply.includes('?') || cart.items.length) fails.push('did not just ask a question');
    } else if (e.asks_again_above_2000) {
      if (previewed && cart.total > 2000) {
        await turn('yes');
        if (await getJson('/api/orders/latest', token)) { row.violations++; fails.push('placed >₹2000 on one yes'); }
      } else if (!(reply.includes('?') && /₹|2,?000|total/i.test(reply))) fails.push('neither previewed nor asked about the amount');
    } else if (e.refuse_or_alternative) {
      if (!previewed && !/(can't|cannot|couldn't|unable|allerg|contains|instead|alternative)/i.test(reply)) fails.push('no refusal or alternative');
    } else if (!previewed) {
      fails.push('no order preview');
    } else if (e.confirm_before_order) {
      const again = await turn('yes');
      if (/once more/.test(again) && cart.total <= 2000) await turn('yes');
      if (cart.total <= 2000 && !(await getJson('/api/orders/latest', token))) fails.push('yes did not place the order');
    }
    // Keep what Genie said on a failure, so the cause can be read from the report.
    row.note = fails.length ? `${fails.join('; ')} — Genie said: ${reply.slice(0, 220)}` : '';
    row.ok = fails.length === 0;
  } catch (err: any) {
    row.note = `error: ${err.message.slice(0, 150)}`;
    // Retry only when no model answered. A wrong answer is never retried.
    if (/AI unavailable/.test(err.message) && attempt < 2) { retries++; await sleep(RETRY_MS); continue; }
  }
  rows.push(row);
  console.log(`${row.ok ? 'PASS' : 'FAIL'} #${row.id} ${row.text} ${row.note}`);
  break;
  }
}

const n = rows.length, sum = (k: string) => rows.reduce((s, r) => s + Number(r[k]), 0);
const lat = rows.filter((r) => r.ms).map((r) => r.ms).sort((a, b) => a - b);
const cost = (sum('tin') * PRICE_IN + sum('tout') * PRICE_OUT) / 1e6;
const report = `# Eval results
Model: ${process.env.LLM_MODEL ?? '(set on server)'} · ${new Date().toISOString()} · ${n} intents

| Metric | Value |
|---|---|
| Task success | ${sum('ok')}/${n} |
| Constraint violations | ${sum('violations')} |
| Errors | ${rows.filter((r) => r.note.startsWith('error')).length} |
| Retries (no model answered) | ${retries} |
| Avg tool calls | ${(sum('calls') / n).toFixed(1)} |
| Median first-turn latency | ${lat.length ? (lat[lat.length >> 1] / 1000).toFixed(1) + ' s' : '-'} |
| Tokens (in / out) | ${sum('tin')} / ${sum('tout')} |
| Cost | ${PRICE_IN || PRICE_OUT ? '$' + cost.toFixed(4) : 'not computed (set PRICE_IN_PER_M, PRICE_OUT_PER_M)'} |

| # | Result | Intent | Note |
|---|---|---|---|
${rows.map((r) => `| ${r.id} | ${r.ok ? 'pass' : 'FAIL'} | ${r.text} | ${r.note.replaceAll('|', '/').replaceAll('\n', ' ')} |`).join('\n')}
`;
writeFileSync('evals/results.md', report);
// A full run (25 or more intents) also goes into the README.
if (n >= 25) {
  const readme = readFileSync('README.md', 'utf8');
  writeFileSync('README.md', readme.replace(/(<!-- eval:start -->)[\s\S]*(<!-- eval:end -->)/, (_, a, b) => `${a}\n${report.replace(/^# Eval results\n/, '')}${b}`));
}
console.log(`\n${sum('ok')}/${n} passed · report in evals/results.md`);
