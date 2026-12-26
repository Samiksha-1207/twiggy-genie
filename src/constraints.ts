// What the user says in chat, turned into limits by code. These only ever tighten.
import { normaliseAllergens, type Diet } from './safety.ts';
import type { Extra } from './commerce.ts';

const A = '(peanuts?|groundnuts?|tree[ _]nuts?|nuts?|dairy|milk|lactose|gluten|wheat|soy|soya|eggs?|shellfish|prawns?|crab|doodh|moongphali|anda)';
const HINDI: Record<string, string> = { doodh: 'dairy', moongphali: 'peanut', anda: 'egg' };

// One allergen or a list of them: "peanuts, dairy and gluten", "doodh aur anda".
const LIST = `${A}(?:\\s*(?:,|&|/|\\+|\\band\\b|\\bor\\b|\\baur\\b)\\s*(?:(?:and|or|no)\\s+)?${A})*`;
const PATTERNS = [
  `\\b(?:allergic to|allergy to|no|without|free of|avoid|bina)\\s+${LIST}\\b`,
  `\\b${LIST}\\s+(?:se\\s+allergy|nahi|nahin|mat|ke bina)\\b`,
  `\\b${LIST}[ -](?:free|allergy|allergies)\\b`,
];

// Allergies people mention that the menu data is not tagged for.
const UNTAGGED = /\b(sesame|til|mustard|sarson|fish|coconut|mushrooms?|corn|onions?|garlic|brinjal|celery|sul(?:ph|f)ites?|chickpeas?|chana)\b/g;

/** Allergies we cannot check, so the user can be told instead of silently ignored. */
export function uncheckedAllergies(text: string): string[] {
  const t = text.toLowerCase();
  if (!/allerg/.test(t)) return [];
  const known = new RegExp(`^${A}$`);
  const direct = [...t.matchAll(/(?:allergic|allergy) to\s+([a-z]+)/g)].map((m) => m[1]).filter((w) => !known.test(w) && w !== 'tree');
  return [...new Set([...direct, ...[...t.matchAll(UNTAGGED)].map((m) => m[1])])];
}

export function readConstraints(text: string, prev: Extra = {}): Extra {
  // "1,500" and "2.5k" are amounts too.
  const t = text.toLowerCase().replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/\b(\d+(?:\.\d+)?)k\b/g, (_, n) => String(Math.round(Number(n) * 1000)));
  const found: string[] = [];
  for (const source of PATTERNS)
    for (const match of t.matchAll(new RegExp(source, 'g')))
      for (const word of match[0].matchAll(new RegExp(`\\b${A}\\b`, 'g'))) found.push(word[1]);
  let diet: Diet | undefined = prev.diet;
  if (/\bjain\b/.test(t)) diet = 'jain';
  else if (diet !== 'jain' && /\bvegetarian\b|\bshaka?hari\b|(?<!non[ -]?)\bveg\b/.test(t) && !/(?:non[ -]?|\bnot (?:a )?)veg/.test(t)) diet = 'veg';
  else if (!diet && /\beggetarian\b/.test(t)) diet = 'eggetarian';
  const money = t.match(/(?:under|below|within|less than|max(?:imum)?|budget(?: is| of)?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,6})(?!\d|\s*(?:min|km))/);
  const hinglish = t.match(/(\d{2,6})\s*(?:rs|rupees?|rupaye)?\s*(?:ke andar|tak|se kam|ke neeche)/);
  const limit = money?.[1] ?? hinglish?.[1];
  return {
    diet,
    exclude_allergens: [...new Set([...(prev.exclude_allergens ?? []), ...normaliseAllergens(found.map((f) => HINDI[f] ?? f))])],
    max_total: limit ? Number(limit) : prev.max_total,
  };
}

/** Only a plain yes counts. "yes but add one more" does not. */
export const isYes = (text: string) =>
  /^\s*(yes|yeah|yep|y|confirm|confirmed|haan ji|haan|ji haan|ha|ok|okay|sure)?[\s,]*(please|place (it|the order)|confirm (the )?order|order it|go ahead|confirm|order kar ?do|kar ?do)?[\s.!]*$/i.test(text) && /[a-z]/i.test(text) && !/^\s*please[\s.!]*$/i.test(text);
