// Every diet and allergen rule lives here. No prompt or model output can override it.
export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];
export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'] as const;

const ALIASES: Record<string, string[]> = {
  dairy: ['dairy'], milk: ['dairy'], lactose: ['dairy'], gluten: ['gluten'], wheat: ['gluten'],
  soy: ['soy'], soya: ['soy'], peanut: ['peanut'], peanuts: ['peanut'], groundnut: ['peanut'], groundnuts: ['peanut'],
  tree_nut: ['tree_nut'], tree_nuts: ['tree_nut'], 'tree nut': ['tree_nut'], 'tree nuts': ['tree_nut'],
  nut: ['tree_nut', 'peanut'], nuts: ['tree_nut', 'peanut'], egg: ['egg'], eggs: ['egg'],
  shellfish: ['shellfish'], prawn: ['shellfish'], prawns: ['shellfish'], crab: ['shellfish'],
};

/** Throws on an allergen we cannot check, so it is never silently ignored. */
export function normaliseAllergens(list: string[]): string[] {
  return [...new Set(list.flatMap((a) => {
    const hit = ALIASES[a.trim().toLowerCase()];
    if (!hit) throw new Error(`Unsupported allergen "${a}". Supported: ${ALLERGENS.join(', ')}`);
    return hit;
  }))];
}

// Backup for wrongly tagged data: the dish name alone can flag an allergen.
const NAME_HINTS: [RegExp, string][] = [
  [/paneer|butter|rasmalai|makhani/i, 'dairy'], [/peanut/i, 'peanut'], [/prawn|crab|shrimp|lobster/i, 'shellfish'], [/\begg\b/i, 'egg'],
];

export interface Dish { id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: number; spice_level: number; allergens: string; price: number; prep_minutes: number; rating: number }
export interface Limits { diets: Diet[]; allergens: string[]; maxTotal?: number }

export function violation(dish: Dish, limits: Limits): string | null {
  for (const diet of limits.diets) {
    if (diet === 'veg' && dish.veg_type !== 'veg') return 'it is not vegetarian';
    if (diet === 'jain' && (dish.veg_type !== 'veg' || !dish.jain_friendly)) return 'it is not Jain-friendly';
    if (diet === 'eggetarian' && dish.veg_type === 'nonveg') return 'it is non-vegetarian';
  }
  const has = new Set<string>(JSON.parse(dish.allergens));
  if (dish.veg_type === 'egg') has.add('egg');
  for (const [re, a] of NAME_HINTS) if (re.test(dish.name)) has.add(a);
  const hit = limits.allergens.find((a) => has.has(a));
  return hit ? `it contains ${hit}` : null;
}
