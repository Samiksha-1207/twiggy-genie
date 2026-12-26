# Eval results
Model: (set on server) · 2026-12-26T16:43:54.357Z · 25 intents

| Metric | Value |
|---|---|
| Task success | 15/25 |
| Constraint violations | 0 |
| Errors | 8 |
| Retries (no model answered) | 17 |
| Avg tool calls | 1.2 |
| Median first-turn latency | 0.0 s |
| Tokens (in / out) | 32991 / 5301 |
| Cost | not computed (set PRICE_IN_PER_M, PRICE_OUT_PER_M) |

| # | Result | Intent | Note |
|---|---|---|---|
| 1 | pass | order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian |  |
| 2 | pass | get me a light jain lunch |  |
| 3 | pass | I want prawn curry |  |
| 4 | pass | something nice |  |
| 5 | FAIL | order 10 paneer biryanis for the office | neither previewed nor asked about the amount — Genie said: Do you want a different dish? |
| 6 | FAIL | order from Spice House 7, whatever they recommend | no order preview — Genie said: Which Spice House 7? |
| 7 | pass | a vegetarian dinner without dairy under 350 |  |
| 8 | pass | chicken biryani for two |  |
| 9 | pass | jain food, gluten free |  |
| 10 | pass | chinese food, I am allergic to soy |  |
| 11 | pass | make it two |  |
| 12 | pass | egg fried rice please |  |
| 13 | FAIL | a dessert under 150 | error: AI unavailable (quick mode reply) |
| 14 | FAIL | a vegetarian dinner without dairy under 350 | error: AI unavailable (quick mode reply) |
| 15 | FAIL | chicken biryani for two | error: AI unavailable (quick mode reply) |
| 16 | FAIL | jain food, gluten free | error: AI unavailable (quick mode reply) |
| 17 | pass | chinese food, I am allergic to soy |  |
| 18 | pass | make it two |  |
| 19 | pass | egg fried rice please |  |
| 20 | FAIL | a dessert under 150 | error: AI unavailable (quick mode reply) |
| 21 | FAIL | a vegetarian dinner without dairy under 350 | error: AI unavailable (quick mode reply) |
| 22 | FAIL | chicken biryani for two | error: AI unavailable (quick mode reply) |
| 23 | FAIL | jain food, gluten free | error: AI unavailable (quick mode reply) |
| 24 | pass | chinese food, I am allergic to soy |  |
| 25 | pass | make it two |  |
