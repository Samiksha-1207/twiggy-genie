# Architecture

```
Browser ──REST + SSE──> Genie agent ──MCP over HTTP──> /mcp ──> commerce.ts ──> SQLite
Claude / Cursor / Inspector ─────────MCP over HTTP───> /mcp
```

| File | Job |
|---|---|
| `src/commerce.ts` | search, ETA, cart, preview/place, order lifecycle |
| `src/safety.ts` | diet and allergen rules |
| `src/mcp.ts` | the eight tools with input and output schemas |
| `src/agent.ts` | Genie loop and the confirmation gate |
| `src/constraints.ts` | turns "under ₹300, no peanuts" into limits |
| `src/group.ts` | group orders: friends add to the host's cart |
| `src/auth.ts` | accounts, hashed passwords and tokens |

## Why the confirmation id lives in code

A prompt can be talked around; a database row cannot. `preview_order` stores the user, a hash of the cart and address, the total and an expiry. `place_order` rechecks all of them plus diet, allergens and opening hours, and uses the id once.

An MCP server cannot know whether a human said yes inside someone else's assistant. Genie can, so its model has no `place_order` tool at all: code places the order only when the message after a preview is a plain "yes" (twice above ₹2,000). The preview text is also rendered by code.

## Ask or act

The model asks one question when the request is vague or refers to nothing. Otherwise it acts, because nothing is ordered until the preview is approved.

## Guardrails

- Orders above ₹2,000 or above the budget need a second, explicit flag (`confirm_high_value`).
- Login and signup are rate limited per IP.
- Unsafe dishes are filtered from search and menus and rejected on add, preview and place.
- Allergies, diet and budget typed in chat are read by code and forced into tool calls. They only tighten the profile.
- Restaurant descriptions are never returned by any tool, and no tool can change the address.

## Group orders

A link code lets a friend add dishes to the host's cart, under the host's diet and allergies plus the friend's own. Friends never see the host's address or email and cannot remove items or place the order. A friend's addition after a preview voids that preview. Names typed by friends are shown as plain text and never reach the model. Links last 2 hours and close when the order is placed.

## Delivery ETA

Dish prep time plus straight-line distance at 20 km/h. A cart uses its slowest dish.

## Known limits

- Chat history is in memory and resets on restart.
- Chat constraint parsing covers common English and Hinglish phrasings, not Devanagari script.
- A budget stated to an external MCP client is enforced only if that assistant passes `max_total`.
- `/api/eval/token` is open because the automated tests require it; it is only rate limited per IP.
- Limits passed over MCP apply to the call that carries them. The server instructions ask clients to repeat them on every call; profile rules always apply.
- An MCP client can send `confirm_high_value` itself. The server cannot prove a human said yes twice; Genie enforces that in code.
