import "server-only";
import { DEPARTMENT_SUBCATEGORIES } from "@/lib/catalogConfig";
import { baseColorName } from "@/lib/db";
import type { Product, SavedSizes } from "@/types/store";
import type { ParsedRequest } from "@/types/agent";
import { aiEnabled, callStructured } from "./llm";
import { tokenize } from "./recommend";

// ─────────────────────────────────────────────────────────────────────────────
// Component 2 – Intent Understanding Service
//
// Turns "tell me when these jeans are under ₹2,000 in size 30" into a
// structured watch request with a FIXED output format (ParsedRequest).
//   • AI path: the language model must answer through one tool whose schema is
//     the output format. Its answer is then validated field by field.
//   • Rules path: a deterministic parser. Used when the AI model is not
//     configured, times out or returns something invalid – and by the planned
//     test scenarios, so expected alerts are known in advance.
// ─────────────────────────────────────────────────────────────────────────────

export interface IntentInput {
  text: string;
  current?: Product | null; // product page the shopper is on
  candidates: Product[]; // catalogue search hits for the text (all, for the AI model)
  ruleCandidates?: Product[]; // the strong hit(s) only, for the rules parser
  savedSizes?: Partial<SavedSizes>;
}

export interface IntentResult {
  parsed: ParsedRequest;
  by: "ai" | "rules";
}

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    intent: { type: "string", enum: ["create_watch", "list_watches", "find_similar", "find_products", "help", "other"], description: "find_products = the shopper wants to browse or buy something now ('looking for', 'show me', 'do you have'), not wait for a change" },
    watchKind: { type: "string", enum: ["product", "launch"], description: "product = a specific existing item; launch = new items that do not exist yet" },
    productRef: { type: "string", enum: ["current", "named", "none"], description: "current = the item on the page the shopper is viewing ('this', 'these', 'it'); named = one of the candidate products; none" },
    productId: { type: ["string", "null"], description: "id of the current product or of exactly one candidate; null if unclear" },
    colorName: { type: ["string", "null"], description: "colour exactly as listed for the product, or null" },
    size: { type: ["string", "null"], description: "size exactly as listed for the product, or null" },
    maxPrice: { type: ["number", "null"], description: "price limit in INR (e.g. 'under ₹2,000' → 2000; '2k' → 2000)" },
    minDiscountPercent: { type: ["number", "null"], description: "e.g. '20% off' → 20" },
    anyPriceDrop: { type: ["boolean", "null"], description: "true for 'price drop', 'cheaper', 'on sale' without a number" },
    wantsStock: { type: ["boolean", "null"], description: "true when the shopper waits for stock ('back in stock', 'when my size is available')" },
    launch: {
      type: ["object", "null"],
      properties: {
        department: { type: ["string", "null"], enum: ["ladies", "men", "kids", "baby", "home", "sport", null] },
        subcategory: { type: ["string", "null"] },
        keywords: { type: "array", items: { type: "string" }, description: "1-3 product words, e.g. ['linen','shirt']" },
      },
    },
    durationDays: { type: ["number", "null"], description: "how long to watch, if the shopper said (e.g. '2 weeks' → 14)" },
  },
  required: ["intent"],
};

function describeProduct(p: Product): string {
  const sizes = Array.from(new Set(p.variants.flatMap((v) => v.sizes.map((s) => s.size))));
  const stock = p.variants
    .map((v) => `${v.colorName}: ${v.sizes.map((s) => `${s.size}=${s.stock}`).join(" ")}`)
    .join("; ");
  return `id=${p.id} | ${p.title} | ${p.department}/${p.subcategory} | price ₹${p.price}${p.originalPrice ? ` (was ₹${p.originalPrice})` : ""} | colours: ${p.variants.map((v) => v.colorName).join(", ")} | sizes: ${sizes.join(", ")} | stock: ${stock}`;
}

async function understandWithAI(input: IntentInput): Promise<ParsedRequest | null> {
  const subcats = Object.entries(DEPARTMENT_SUBCATEGORIES)
    .map(([d, s]) => `${d}: ${s.join(", ")}`)
    .join("\n");
  const system = [
    "You are the request-understanding step of LINEA's shopping concierge on the LINEA India fashion store.",
    "Your only job is to turn the shopper's message into the fixed output format by calling the tool. Never invent products, sizes or colours: use only those listed.",
    "You do not decide whether alerts are sent and you do not write replies.",
    "Rules: a 'product' watch is about an existing item; a 'launch' watch is about new items that are not in the catalogue yet ('new arrivals', 'when the new … launches').",
    "If the shopper says 'this', 'these', 'it' and a current product is given, use productRef=current.",
    "Always fill maxPrice when the shopper names a price limit ('under 2000', '2k', '2000 ke andar'), even if the item already costs less than that.",
    "If several candidates fit equally, set productId to null. Leave fields null when not stated. Prices are INR.",
    "If the shopper wants to browse or buy something now ('I am looking for red jeans', 'show me black dresses', 'do you have linen shirts') rather than wait for a price, stock or launch change, use intent=find_products.",
  ].join("\n");
  const user = [
    `Today: ${new Date().toISOString().slice(0, 10)}`,
    input.current ? `Current product page: ${describeProduct(input.current)}` : "Current product page: none",
    input.candidates.length
      ? `Catalogue candidates for the message:\n${input.candidates.map(describeProduct).join("\n")}`
      : "Catalogue candidates: none",
    `Departments and subcategories:\n${subcats}`,
    input.savedSizes ? `Shopper's saved sizes: top ${input.savedSizes.top ?? "-"}, bottom ${input.savedSizes.bottom ?? "-"}` : "",
    `Shopper message: """${input.text.slice(0, 600)}"""`,
  ].join("\n\n");
  return callStructured<ParsedRequest>({
    system,
    user,
    toolName: "record_shopper_request",
    toolDescription: "Record the structured meaning of the shopper's message.",
    schema: OUTPUT_SCHEMA,
  });
}

// ── Validation: the AI answer must fit the catalogue, field by field ─────────

function validate(p: ParsedRequest, input: IntentInput): ParsedRequest | null {
  const intents = ["create_watch", "list_watches", "find_similar", "find_products", "help", "other"];
  if (!p || !intents.includes(p.intent)) return null;
  const out: ParsedRequest = { intent: p.intent };
  out.watchKind = p.watchKind === "launch" ? "launch" : "product";
  const all = [...(input.current ? [input.current] : []), ...input.candidates];
  const product = p.productId ? all.find((x) => x.id === p.productId) : undefined;
  out.productRef = product ? (input.current && product.id === input.current.id ? "current" : "named") : p.productRef === "current" && input.current ? "current" : "none";
  out.productId = product?.id ?? (out.productRef === "current" ? input.current?.id : null) ?? null;
  const target = all.find((x) => x.id === out.productId);
  if (target && p.colorName) {
    const c = target.variants.find((v) => v.colorName.toLowerCase() === String(p.colorName).toLowerCase());
    out.colorName = c?.colorName ?? null;
  }
  if (target && p.size) {
    const sizes = target.variants.flatMap((v) => v.sizes.map((s) => s.size));
    out.size = sizes.find((s) => s.toLowerCase() === String(p.size).toLowerCase()) ?? String(p.size).toUpperCase();
  } else if (p.size) out.size = String(p.size);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : null);
  out.maxPrice = num(p.maxPrice);
  const d = num(p.minDiscountPercent);
  out.minDiscountPercent = d && d < 95 ? d : null;
  out.anyPriceDrop = Boolean(p.anyPriceDrop);
  out.wantsStock = Boolean(p.wantsStock);
  const days = num(p.durationDays);
  out.durationDays = days ? Math.min(days, 180) : null;
  if (out.watchKind === "launch") {
    const depts = ["ladies", "men", "kids", "baby", "home", "sport"];
    out.launch = {
      department: p.launch?.department && depts.includes(p.launch.department) ? p.launch.department : null,
      subcategory: p.launch?.subcategory ?? null,
      keywords: (p.launch?.keywords ?? []).map((k) => String(k).toLowerCase()).filter(Boolean).slice(0, 4),
    };
  }
  return out;
}

// ── Rules path ───────────────────────────────────────────────────────────────

const DEPT_WORDS: Record<string, string> = {
  ladies: "ladies", women: "ladies", womens: "ladies", woman: "ladies", her: "ladies",
  men: "men", mens: "men", man: "men", him: "men",
  kids: "kids", kid: "kids", boys: "kids", girls: "kids", children: "kids",
  baby: "baby", babies: "baby", infant: "baby",
  home: "home", sport: "sport", sports: "sport", gym: "sport", running: "sport",
};

function parsePrice(text: string): number | null {
  const t = text.toLowerCase().replace(/,/g, "");
  const m =
    t.match(/(?:under|below|less than|lower than|cheaper than|up ?to|within|max(?:imum)?|at most|no more than|<|drops? (?:to|below|under)|falls? (?:to|below|under)|goes (?:to|below|under)|for|around|budget(?: of| is)?)\s*(?:rs\.?|₹|inr)?\s*(\d+(?:\.\d+)?)\s*(k)?\b/) ??
    t.match(/(?:rs\.?|₹|inr)\s*(\d+(?:\.\d+)?)\s*(k)?\b/) ??
    t.match(/(\d+(?:\.\d+)?)\s*(k)?\s*(?:rs\.?|₹|rupees?|rupaye)?\s*(?:ke andar|ke neeche|se kam|se neeche|tak)\b/);
  if (!m) return null;
  const n = parseFloat(m[1]) * (m[2] ? 1000 : 1);
  return n >= 50 ? Math.round(n) : null;
}

function findSize(text: string, product?: Product | null): string | null {
  const sizes = product ? Array.from(new Set(product.variants.flatMap((v) => v.sizes.map((s) => s.size)))) : [];
  const t = ` ${text.toLowerCase()} `;
  // "size 30", "size m", "waist 30", "in xs", "my size is l"
  const explicit = t.match(/\b(?:size|sz|waist|in)\s*(?:is\s*)?([a-z0-9]{1,4}(?:-[a-z0-9]{1,4})?)\b/g) ?? [];
  for (const chunk of explicit) {
    const val = chunk.replace(/^\s*(size|sz|waist|in)\s*(is\s*)?/, "").trim();
    if (product) {
      const hit = sizes.find((s) => s.toLowerCase() === val);
      if (hit) return hit;
    } else if (/^(xxs|xs|s|m|l|xl|xxl|\d{2}|\d+-\d+[ym])$/.test(val)) return val.toUpperCase().replace(/(\d)(Y|M)$/i, "$1$2");
  }
  if (product) {
    // multi-character sizes can appear alone ("XL", "4-6Y", "28")
    for (const s of sizes) {
      if (s.length >= 2 && s !== "One Size" && new RegExp(`\\b${s.toLowerCase().replace(/-/g, "\\-")}\\b`).test(t)) return s;
    }
  }
  // "size M" for an item that doesn't come in M: keep it, so the shopper is asked rather than given a guess
  const named = t.match(/\b(?:size|sz|waist)\s*(?:is\s*)?(xxs|xs|s|m|l|xl|xxl|\d{2})\b/);
  if (named) return named[1].toUpperCase();
  return null;
}

function findColour(text: string, product?: Product | null): string | null {
  if (!product) return null;
  const t = text.toLowerCase();
  const exact = product.variants.find((v) => t.includes(v.colorName.toLowerCase()));
  if (exact) return exact.colorName;
  const base = product.variants.find((v) => {
    const b = baseColorName(v.colorName).toLowerCase();
    return b !== "multi" && new RegExp(`\\b${b}\\b`).test(t);
  });
  return base?.colorName ?? null;
}

export function understandWithRules(input: IntentInput): ParsedRequest {
  const text = input.text.trim();
  const t = text.toLowerCase();

  if (/^(hi|hello|hey|help|what can you do|how does (this|it) work)\b/.test(t) && t.length < 40) return { intent: "help" };
  if (/\b(my|show|list|see)\b.*\b(watch(es|list)?|alerts?)\b|\bwhat am i watching\b/.test(t)) return { intent: "list_watches" };
  if (/\b(similar|alternative|alternatives|something like|instead|other options|substitute)\b/.test(t) && !/\b(tell|notify|alert|let me know)\b/.test(t)) {
    return { intent: "find_similar", productRef: input.current ? "current" : input.candidates[0] ? "named" : "none", productId: input.current?.id ?? input.candidates[0]?.id ?? null };
  }

  // Browsing now ("looking for red jeans", "show me black dresses") rather than waiting for a change
  const waitingWords = /\b(tell|notify|alert|let me know|ping|remind|watch|track|when|until|back in stock|restock|price drop|cheaper|under|below|launch)\b/.test(t);
  if (/\b(looking (for|of)|look(ing)? out for|searching for|search for|show me|find me|do you (have|sell)|have you got|i want|i need|want to buy|need to buy|any|chahiye|dikhao|dikha do|milega|hai kya)\b/.test(t) && !waitingWords) {
    return { intent: "find_products" };
  }

  const refersToCurrent = Boolean(input.current) && (/\b(this|these|it|them|that one)\b/.test(t) || input.candidates.length === 0 || input.candidates[0]?.id === input.current?.id);
  const launchy = /\b(new (arrivals?|launch(es)?|collection|drop|styles?|season|range)|launch(es|ed)?|arrive|arrives|comes out|come out|when .* (is|are) (released|out))\b/.test(t);

  // Duration
  let durationDays: number | null = null;
  const dm = t.match(/(?:for|next|within)\s+(\d+|a|one|two|three|four)\s*(day|week|month)s?/);
  if (dm) {
    const words: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4 };
    const n = words[dm[1]] ?? parseInt(dm[1], 10);
    durationDays = n * (dm[2] === "day" ? 1 : dm[2] === "week" ? 7 : 30);
  }

  const maxPrice = parsePrice(text);
  const pct = t.match(/(\d{1,2})\s*(?:%|percent)\s*(?:off|discount|down|cheaper|drop)?/);
  const minDiscountPercent = pct ? parseInt(pct[1], 10) : null;
  const anyPriceDrop = !maxPrice && !minDiscountPercent && /\b(price drop|drops?|cheaper|on sale|sale|discount|reduced|goes down|lower price|price falls?)\b/.test(t);
  const wantsStock = /\b(back in stock|restock(ed)?|in stock|available|availability|comes back|come back|is back|are back|sold out|my size|gets back)\b/.test(t);

  if (launchy && !refersToCurrent) {
    const tokens = tokenize(text).filter((w) => !["new", "arrival", "arrivals", "launch", "launches", "launched", "collection", "arrive", "arrives", "comes", "out", "season", "range", "styles", "style"].includes(w));
    let department: string | null = null;
    for (const w of t.split(/[^a-z]+/)) if (DEPT_WORDS[w]) { department = DEPT_WORDS[w]; break; }
    const keywords = tokens.filter((w) => !DEPT_WORDS[w] && w !== "ladies" && w !== "men").slice(0, 3);
    return {
      intent: "create_watch",
      watchKind: "launch",
      productRef: "none",
      productId: null,
      maxPrice,
      minDiscountPercent: null,
      anyPriceDrop: false,
      wantsStock: false,
      size: findSize(text, null),
      launch: { department, subcategory: null, keywords },
      durationDays,
    };
  }

  // Product watch
  let product: Product | null | undefined = null;
  if (refersToCurrent) product = input.current;
  else if (input.candidates.length === 1) product = input.candidates[0];
  const watchy = /\b(tell|notify|alert|let me know|ping|message|remind|watch|track|inform|wait)\b/.test(t) || maxPrice || minDiscountPercent || anyPriceDrop || wantsStock;
  if (!watchy) return { intent: "other" };

  return {
    intent: "create_watch",
    watchKind: "product",
    productRef: product ? (product.id === input.current?.id ? "current" : "named") : "none",
    productId: product?.id ?? null,
    colorName: findColour(text, product),
    size: findSize(text, product),
    maxPrice,
    minDiscountPercent,
    anyPriceDrop,
    wantsStock,
    durationDays,
  };
}

/** Picks the product among candidates the rules parser should use (strong top hit only). */
export function pickCandidate(hits: { product: Product; score: number }[]): Product[] {
  if (hits.length === 0) return [];
  if (hits.length === 1 || hits[0].score >= hits[1].score * 1.3) return [hits[0].product];
  return hits.map((h) => h.product);
}

export async function understand(input: IntentInput, opts: { forceRules?: boolean } = {}): Promise<IntentResult> {
  if (!opts.forceRules && aiEnabled()) {
    const raw = await understandWithAI(input);
    const valid = raw ? validate(raw, input) : null;
    if (valid) {
      // Safety net: if the shopper typed a price limit and the AI left it out, take it from their words
      if (valid.intent === "create_watch" && !valid.maxPrice) {
        const typed = parsePrice(input.text);
        if (typed) {
          valid.maxPrice = typed;
          valid.anyPriceDrop = false;
        }
      }
      return { parsed: valid, by: "ai" };
    }
  }
  return { parsed: understandWithRules({ ...input, candidates: input.ruleCandidates ?? input.candidates }), by: "rules" };
}
