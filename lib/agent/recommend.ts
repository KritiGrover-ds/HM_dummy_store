import "server-only";
import { baseColorName, getAllProducts, getUserMetrics } from "@/lib/db";
import { SUBCATEGORY_GROUPS } from "@/lib/catalogConfig";
import { formatINR } from "@/lib/catalogConfig";
import type { Product } from "@/types/store";
import type { ProductMini } from "@/types/agent";

// ─────────────────────────────────────────────────────────────────────────────
// Component 9 – Substitute and Recommendation Engine
//
// Finds similar items from the retailer's own range, ranked by how close they
// are, price, stock and reviews, plus the shopper's own habits.
// Prototype: TF-IDF text similarity over title, category, description, fit,
// composition and tags (no outside service). A text-embedding model can be
// dropped in behind textSimilarity() later without changing callers.
// ─────────────────────────────────────────────────────────────────────────────

const STOP = new Set(
  "a an and the of in on for to with me my i it its this these that those is are be when if tell let know notify alert please want need size under below less than drops drop price back stock available rs inr only just".split(
    " "
  )
);

const SYNONYMS: Record<string, string> = {
  tee: "t-shirt", tees: "t-shirt", tshirt: "t-shirt", tshirts: "t-shirt", "t-shirts": "t-shirt",
  jean: "jeans", denims: "denim", trouser: "trousers", pants: "trousers", pant: "trousers",
  hoody: "hoodie", hoodies: "hoodie", sweatshirts: "sweatshirt", dresses: "dress", shirts: "shirt",
  jackets: "jacket", coats: "coat", blazers: "blazer", skirts: "skirt", tops: "top", polos: "polo",
  candles: "candle", vases: "vase", rugs: "rug", cushions: "cushion", leggings: "leggings",
  shorts: "shorts", cardigans: "cardigan", jumpers: "jumper", sweater: "jumper", sweaters: "jumper",
  women: "ladies", womens: "ladies", woman: "ladies", mens: "men", boys: "kids", girls: "kids",
};

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[™®]/g, "")
    .replace(/[^a-z0-9\- ]+/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^-+|-+$/g, ""))
    .filter((t) => t.length > 1 && !STOP.has(t) && !/^\d+$/.test(t))
    .map((t) => SYNONYMS[t] ?? t);
}

function productText(p: Product): string {
  return [p.title, p.title, p.subcategory, p.department, p.fit, p.composition, p.description, ...p.tags].join(" ");
}

function groupOf(subcategory: string): string {
  for (const [g, subs] of Object.entries(SUBCATEGORY_GROUPS)) if (subs.includes(subcategory)) return g;
  return subcategory;
}

// ── TF-IDF ──────────────────────────────────────────────────────────────────

type Vec = Map<string, number>;

function buildIndex(products: Product[]) {
  const docs = products.map((p) => tokenize(productText(p)));
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const n = products.length;
  const idf = (t: string) => Math.log((n + 1) / ((df.get(t) ?? 0) + 1)) + 1;
  const vec = (tokens: string[]): Vec => {
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    const v: Vec = new Map();
    let norm = 0;
    for (const [t, c] of tf) {
      const w = c * idf(t);
      v.set(t, w);
      norm += w * w;
    }
    norm = Math.sqrt(norm) || 1;
    for (const [t, w] of v) v.set(t, w / norm);
    return v;
  };
  return { vectors: docs.map(vec), vec };
}

function cosine(a: Vec, b: Vec): number {
  let s = 0;
  for (const [t, w] of a) s += w * (b.get(t) ?? 0);
  return s;
}

// ── Catalogue search (used by the capture service to resolve "the linen shirt") ──

export interface SearchHit {
  product: Product;
  score: number;
}

export async function searchCatalogue(text: string, limit = 5): Promise<SearchHit[]> {
  const products = await getAllProducts();
  const queryTokens = tokenize(text);
  if (queryTokens.length === 0) return [];
  const { vectors, vec } = buildIndex(products);
  const q = vec(queryTokens);
  return products
    .map((p, i) => {
      const titleTokens = new Set(tokenize(p.title));
      const titleHits = queryTokens.filter((t) => titleTokens.has(t)).length;
      return { product: p, score: cosine(q, vectors[i]) + 0.25 * titleHits };
    })
    .filter((h) => h.score > 0.15)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// ── Stock helpers ───────────────────────────────────────────────────────────

export function stockFor(p: Product, size?: string, colorName?: string): number {
  let total = 0;
  for (const v of p.variants) {
    if (colorName && v.colorName.toLowerCase() !== colorName.toLowerCase()) continue;
    for (const s of v.sizes) if (!size || s.size === size) total += s.stock;
  }
  return total;
}

/** First colour that has the size in stock (used for the image and link). */
export function bestVariant(p: Product, size?: string, colorName?: string) {
  const pool = colorName ? p.variants.filter((v) => v.colorName.toLowerCase() === colorName.toLowerCase()) : p.variants;
  return pool.find((v) => v.sizes.some((s) => (!size || s.size === size) && s.stock > 0)) ?? pool[0] ?? p.variants[0];
}

export function toMini(p: Product, opts: { size?: string; colorName?: string; why?: string } = {}): ProductMini {
  const v = bestVariant(p, opts.size, opts.colorName);
  return {
    productId: p.id,
    slug: p.slug,
    title: p.title,
    price: p.price,
    originalPrice: p.originalPrice,
    imageUrl: v?.imageUrl ?? p.primaryImageUrl,
    colorName: v?.colorName,
    size: opts.size,
    why: opts.why,
  };
}

// ── Similar items ───────────────────────────────────────────────────────────

export interface SimilarRequest {
  /** The wanted product (for substitutes). */
  product?: Product;
  /** Or free text (e.g. a launch request) when there is no product. */
  text?: string;
  department?: string;
  size?: string;
  maxPrice?: number;
  userId?: string;
  excludeIds?: string[];
  limit?: number;
}

/**
 * Ranks the catalogue for a substitute:
 *   0.35 text similarity · 0.30 same category group · 0.15 price closeness
 *   0.10 rating · 0.10 shopper affinity (department / category / colour)
 * Hard filters: same department, in stock (in the shopper's size if given),
 * within budget (maxPrice, or 25% above the wanted item's price).
 */
export async function findSimilar(req: SimilarRequest): Promise<ProductMini[]> {
  const products = await getAllProducts();
  const { vectors, vec } = buildIndex(products);
  const target = req.product;
  const q = target ? vectors[products.findIndex((p) => p.id === target.id)] ?? vec(tokenize(productText(target))) : vec(tokenize(req.text ?? ""));
  const department = req.department ?? target?.department;
  const budget = req.maxPrice ?? (target ? Math.round(target.price * 1.25) : undefined);
  const exclude = new Set([...(req.excludeIds ?? []), ...(target ? [target.id] : [])]);
  const affinity = req.userId ? await getUserMetrics(req.userId) : {};
  const aff = (k: string) => Number((affinity as Record<string, unknown>)[k] ?? 0);
  const maxAff = Math.max(1, ...Object.entries(affinity).filter(([k]) => k.includes("_affinity:")).map(([, v]) => Number(v) || 0));

  const scored = products
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => !exclude.has(p.id))
    .filter(({ p }) => !department || p.department === department)
    .filter(({ p }) => stockFor(p, req.size) > 0)
    .filter(({ p }) => !req.size || p.variants.some((v) => v.sizes.some((s) => s.size === req.size)))
    .filter(({ p }) => budget === undefined || p.price <= budget)
    .map(({ p, i }) => {
      const text = cosine(q, vectors[i]);
      const sameGroup = target ? (groupOf(p.subcategory) === groupOf(target.subcategory) ? 1 : 0) : 0;
      const ref = target?.price ?? budget ?? p.price;
      const priceClose = 1 - Math.min(1, Math.abs(p.price - ref) / Math.max(ref, 1));
      const colourAff = Math.max(0, ...p.variants.map((v) => aff(`color_affinity:${baseColorName(v.colorName)}`)));
      const personal = (aff(`dept_affinity:${p.department}`) + aff(`subcat_affinity:${p.subcategory}`) + colourAff) / (3 * maxAff);
      const score = 0.35 * text + 0.3 * sameGroup + 0.15 * priceClose + 0.1 * (p.rating / 5) + 0.1 * personal;
      return { p, score, sameGroup };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, req.limit ?? 3);

  return scored.map(({ p, sameGroup }) => {
    const bits = [sameGroup ? "Same category" : "Similar style", formatINR(p.price)];
    if (p.isSale) bits.push("on sale");
    if (req.size) bits.push(`size ${req.size} in stock`);
    bits.push(`rated ${p.rating}`);
    return toMini(p, { size: req.size, why: bits.join(" · ") });
  });
}
