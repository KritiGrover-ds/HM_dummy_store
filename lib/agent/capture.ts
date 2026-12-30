import "server-only";
import { getProductById, getUserMetrics } from "@/lib/db";
import { getRedis } from "@/lib/redis";
import { agentKeys } from "./keys";
import { formatINR } from "@/lib/catalogConfig";
import type { Product, User } from "@/types/store";
import type { AgentChannel, AgentReply, ConciergeContext, ParsedRequest, Watch } from "@/types/agent";
import { pickCandidate, understand } from "./intent";
import { findSimilar, searchCatalogue, stockFor, toMini } from "./recommend";
import { getPrefs, getUserWatches, newWatchId, saveWatch, setPending, takePending, type PendingRequest } from "./store";
import { alreadyMet, discountTarget, launchPhrase } from "./trigger";
import { recordResponse } from "./responses";
import { getShopperInsights } from "./insights";

// ─────────────────────────────────────────────────────────────────────────────
// Component 1 – Watchlist Capture Service
//
// One entry point for every channel (website concierge today; WhatsApp and the
// service console later call the same function). It:
//   1. checks who the shopper is
//   2. sends the request to the Intent Understanding Service (component 2)
//   3. checks it against the catalogue (product, colour, size exist)
//   4. fills gaps from the shopper profile, or asks ONE short question
//   5. saves the watch and confirms back in plain language
// Replies are written by rules, not by the AI model.
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_DAYS = 30;

export interface CaptureInput {
  user: User | null;
  text: string;
  context?: ConciergeContext;
  channel?: AgentChannel;
  /** Planned test scenarios use the rules parser so expected alerts are known in advance. */
  forceRules?: boolean;
}

const HELP_TEXT =
  "I'm LINEA's shopping concierge. Tell me what you're waiting for and I'll keep watching the store for you. For example:\n" +
  "• “Tell me when these jeans are under ₹2,000 in size 30”\n" +
  "• “Let me know when the oversized hoodie is back in XS”\n" +
  "• “Alert me when new linen shirts for men launch”\n" +
  "• “Show me something similar”";

function fmtDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
}

function allSizes(p: Product): string[] {
  return Array.from(new Set(p.variants.flatMap((v) => v.sizes.map((s) => s.size))));
}

/** Saved size from the profile that fits this product's size system. */
function profileSize(p: Product, user: User, mostChosen?: string): string | undefined {
  const sizes = allSizes(p);
  if (sizes.length <= 1) return undefined;
  const letter = sizes.some((s) => /^(XS|S|M|L|XL|XXL)$/.test(s));
  const numeric = sizes.some((s) => /^\d{2}$/.test(s));
  const candidates = [letter ? user.savedSizes?.top : undefined, numeric ? user.savedSizes?.bottom : undefined, mostChosen];
  return candidates.find((s): s is string => Boolean(s && sizes.includes(s)));
}

export function describeConditions(w: Pick<Watch, "conditions" | "priceAtCreation" | "size" | "colorName" | "kind">): string {
  const parts: string[] = [];
  const c = w.conditions;
  if (typeof c.maxPrice === "number") parts.push(`it's ${formatINR(c.maxPrice)} or less`);
  else if (c.minDiscountPercent) {
    const t = discountTarget(w as Watch);
    parts.push(`it's ${c.minDiscountPercent}% off${t ? ` (${formatINR(t)} or less)` : ""}`);
  } else if (c.anyPriceDrop && w.priceAtCreation) parts.push(`the price drops below ${formatINR(w.priceAtCreation)}`);
  if (w.kind === "product" && (c.needsStock || w.size)) {
    parts.push(parts.length ? `${w.size ? `size ${w.size}` : "it"} is in stock` : `${w.size ? `size ${w.size}` : "it"} is back in stock`);
  }
  return parts.join(" and ");
}

function summarise(w: Watch): string {
  const until = `I'm watching until ${fmtDate(w.expiresAt)}.`;
  if (w.kind === "launch") {
    const l = w.launch!;
    return `I'll tell you when new ${launchPhrase(l)} launch${w.conditions.maxPrice ? ` at ${formatINR(w.conditions.maxPrice)} or less` : ""}${w.size ? ` in size ${w.size}` : ""}. ${until}`;
  }
  const item = [w.productTitle, w.colorName].filter(Boolean).join(" in ");
  const filled = w.filledFromProfile.includes("size") ? ` I used your saved size ${w.size} – tell me if you'd like a different one.` : "";
  const assumed = w.conditions.anyPriceDrop && !w.requestText.match(/drop|cheap|sale|discount|reduc|lower/i) ? " You didn't give a price, so I'll tell you about any price drop." : "";
  return `I'll watch the ${item} and tell you when ${describeConditions(w)}. ${until}${filled}${assumed}`;
}

// ── Main entry point ────────────────────────────────────────────────────────

export async function handleShopperMessage(input: CaptureInput): Promise<AgentReply> {
  const text = (input.text ?? "").trim().slice(0, 600);
  const context = input.context ?? {};
  if (!input.user) {
    return { text: "Please sign in so I can save your watches and send alerts to your LINEA inbox.", needsLogin: true };
  }
  const user = input.user;
  if (!text) return { text: HELP_TEXT };

  // A reply to the one question asked earlier?
  const pending = await takePending(user.id);
  if (pending) {
    const resolved = await resolvePending(pending, text);
    if (resolved) return createProductWatch(user, resolved.parsed, pending.text, pending.context, pending.understoodBy, input.channel ?? "web");
  }

  // A follow-up that only refines the last search ("black colour", "under 2000", "in blue")?
  const last = await getLastSearch(user.id);
  // Only a plain follow-up counts: not on a product page, and not a request to watch or alert
  const wantsWatch = /\b(tell|notify|alert|let me know|remind|watch|track|when|batana|bata dena|back in stock|restock|size|sizes)\b/i.test(text);
  const refined = last && !context.productId && !wantsWatch ? refineSearch(text, last) : null;
  if (refined) {
    const found = (await searchCatalogue(refined.query, 12)).map((h) => h.product);
    return findProductsReply(user.id, refined, found, "rules");
  }

  const current = context.productId ? await getProductById(context.productId) : null;
  const hits = (await searchCatalogue(text, 5)).filter((h) => h.product.id !== current?.id);
  const forRules = pickCandidate(hits);
  const intentInput = { text, current, candidates: hits.map((h) => h.product), ruleCandidates: forRules, savedSizes: user.savedSizes };
  let { parsed, by } = await understand(intentInput, { forceRules: input.forceRules });
  // On a product page, "red under 2000" is about this item – unless a different kind of item is named
  if (current && parsed.intent === "find_products" && itemWordsOf(text).length === 0) {
    const asWatch = await understand(intentInput, { forceRules: true });
    if (asWatch.parsed.intent === "create_watch") parsed = { ...asWatch.parsed, productRef: "current", productId: current.id, watchKind: "product" };
    else parsed = { intent: "create_watch", watchKind: "product", productRef: "current", productId: current.id, maxPrice: parsePriceLimit(text), anyPriceDrop: !parsePriceLimit(text) };
  }
  // The AI saw every candidate; for the rules parser keep ambiguity visible
  if (by === "rules" && parsed.intent === "create_watch" && parsed.watchKind === "product" && !parsed.productId && forRules.length > 1) {
    return askWhichProduct(user, text, parsed, forRules, context, by);
  }
  if (by === "ai" && parsed.intent === "create_watch" && parsed.watchKind === "product" && !parsed.productId && hits.length > 1) {
    return askWhichProduct(user, text, parsed, hits.map((h) => h.product), context, by);
  }

  switch (parsed.intent) {
    case "help":
      return helpReply(user.id, by);
    case "list_watches": {
      const watches = (await getUserWatches(user.id)).filter((w) => w.status === "active" || w.status === "paused");
      return {
        text: watches.length ? `You have ${watches.length} watch${watches.length > 1 ? "es" : ""}. You can pause or remove them on your Watchlist page.` : "You're not watching anything yet. Tell me what you're waiting for.",
        watches,
        understoodBy: by,
      };
    }
    case "find_similar": {
      const product = parsed.productId ? await getProductById(parsed.productId) : current;
      if (!product) return { text: "Which item would you like alternatives for? Open its page, or tell me its name.", understoodBy: by };
      const size = context.size ?? profileSize(product, user);
      const products = await findSimilar({ product, size, userId: user.id, limit: 4 });
      return {
        text: products.length ? `Here are similar styles to the ${product.title}${size ? ` available in size ${size}` : ""}:` : `I couldn't find close alternatives to the ${product.title} right now.`,
        products,
        understoodBy: by,
      };
    }
    case "find_products": {
      const search = parseSearch(text);
      const found = (await searchCatalogue(search.query, 12)).map((h) => h.product);
      return findProductsReply(user.id, search, found, by);
    }
    case "create_watch":
      if (parsed.watchKind === "launch") return createLaunchWatch(user, parsed, text, by, input.channel ?? "web");
      return createProductWatch(user, parsed, text, context, by, input.channel ?? "web");
    default:
      return { text: `I didn't quite get that. ${HELP_TEXT}`, understoodBy: by };
  }
}

// ── Browsing: "I'm looking for red jeans" ──────────────────────────────────

const COLOUR_WORDS: Record<string, string> = {
  black: "black", white: "white", grey: "grey", gray: "grey", beige: "beige", blue: "blue", navy: "blue",
  green: "green", olive: "green", pink: "pink", brown: "brown", red: "red", maroon: "red", burgundy: "red",
  yellow: "yellow", purple: "purple", lilac: "purple", orange: "orange", cream: "cream", khaki: "khaki",
  gold: "gold", silver: "silver",
};

function requestedColour(text: string): string | null {
  for (const w of text.toLowerCase().split(/[^a-z]+/)) if (COLOUR_WORDS[w]) return COLOUR_WORDS[w];
  return null;
}

function hasColour(p: Product, colour: string): string | undefined {
  return p.variants.find((v) => {
    const name = v.colorName.toLowerCase();
    return name.split(/[^a-z]+/).some((w) => COLOUR_WORDS[w] === colour);
  })?.colorName;
}

const FILLER = new Set([
  "looking", "look", "for", "of", "the", "and", "pair", "pairs", "some", "show", "find", "have", "you", "want", "need",
  "buy", "any", "please", "searching", "search", "with", "that", "are", "sell", "got", "color", "colour", "colours",
  "colors", "one", "ones", "only", "what", "about", "how", "in", "do", "me", "can", "also", "now", "instead", "same",
  "under", "below", "less", "than", "within", "upto", "budget", "rs", "inr", "price", "cheaper", "more", "options", "option",
  "something", "item", "items", "available", "is", "there", "its", "it", "them", "those", "these", "this", "wala", "wali",
  "size", "sizes", "chahiye", "mujhe", "hai", "mein", "me", "ka", "ki", "ke", "aur", "bhi", "andar", "neeche", "kam", "se", "tak", "dikhao", "rupees", "rupaye",
]);

export interface SearchRequest {
  query: string; // words used to search the catalogue
  item: string; // what kind of item, e.g. "denim jacket"
  colour: string | null;
  maxPrice: number | null;
}

const parsePriceLimit = (text: string) => priceLimit(text);
function priceLimit(text: string): number | null {
  const t = text.toLowerCase().replace(/,/g, "");
  const m = t.match(/(?:under|below|less than|within|upto|up to|max|budget(?: of| is)?|<)\s*(?:rs\.?|₹|inr)?\s*(\d+(?:\.\d+)?)\s*(k)?/) ?? t.match(/(?:rs\.?|₹|inr)\s*(\d+(?:\.\d+)?)\s*(k)?/);
  // Hinglish: "2000 ke andar", "2000 se kam", "2000 tak"
  const h = m ? null : t.match(/(\d+(?:\.\d+)?)\s*(k)?\s*(?:rs\.?|₹|rupees?|rupaye)?\s*(?:ke andar|ke neeche|se kam|se neeche|tak)\b/);
  const hit = m ?? h;
  if (!hit) return null;
  const n = parseFloat(hit[1]) * (hit[2] ? 1000 : 1);
  return n >= 50 ? Math.round(n) : null;
}

function itemWordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !COLOUR_WORDS[w] && !FILLER.has(w) && !/^(i|am|a|an|to|my|is)$/.test(w))
    .map((w) => SYNONYMS[w] ?? w);
}

/** Everyday words → the names the store uses. */
const SYNONYMS: Record<string, string> = {
  sweater: "jumper", sweaters: "jumpers", pullover: "jumper", pullovers: "jumpers", jersey: "jumper",
  trouser: "trousers", pant: "trousers", pants: "trousers",
  tee: "t-shirt", tees: "t-shirts", tshirt: "t-shirt", tshirts: "t-shirts", sneaker: "trainers", sneakers: "trainers",
};

export function parseSearch(text: string): SearchRequest {
  const words = itemWordsOf(text);
  const item = words.slice(-3).join(" ");
  const colour = requestedColour(text);
  return { query: [colour, ...words].filter(Boolean).join(" ") || text, item, colour, maxPrice: priceLimit(text) };
}

/** "black colour" / "under 2000" / "in blue" after a search → the last search, refined. */
function refineSearch(text: string, last: SearchRequest): SearchRequest | null {
  if (itemWordsOf(text).length > 0) return null; // names a new kind of item → a new request
  const colour = requestedColour(text);
  const maxPrice = priceLimit(text);
  if (!colour && !maxPrice) return null;
  const c = colour ?? last.colour;
  return { query: [c, last.item].filter(Boolean).join(" "), item: last.item, colour: c, maxPrice: maxPrice ?? last.maxPrice };
}

async function getLastSearch(userId: string): Promise<SearchRequest | null> {
  try {
    const raw = await getRedis().get(agentKeys.lastSearch(userId));
    return raw ? (JSON.parse(raw) as SearchRequest) : null;
  } catch {
    return null;
  }
}

async function saveLastSearch(userId: string, s: SearchRequest): Promise<void> {
  try {
    await getRedis().set(agentKeys.lastSearch(userId), JSON.stringify(s), "EX", 30 * 60);
  } catch {
    /* memory is a convenience; never block the reply */
  }
}

/** "jumpers" → "jumper" for a count of one; words like jeans or trousers stay as they are. */
const oneOf = (label: string) =>
  label.split(" ").map((w, i, all) => (i === all.length - 1 && !/^(jeans|trousers|shorts|leggings|dungarees|joggers|pants)$/.test(w) ? singular(w) : w)).join(" ");
const singular = (w: string) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

/** Does the product's title contain every word of the item ("denim jacket")? */
function exactMatch(p: Product, item: string): boolean {
  const words = item.split(" ").filter(Boolean).map(singular);
  if (words.length === 0) return false;
  // Product name only: a category like "Jackets & Blazers" would make a blazer count as a "jacket"
  const title = p.title.toLowerCase().split(/[^a-z0-9]+/).map(singular);
  return words.every((w) => title.includes(w));
}

async function findProductsReply(userId: string, s: SearchRequest, found: Product[], by: "ai" | "rules"): Promise<AgentReply> {
  await saveLastSearch(userId, s);
  const label = s.item || "items";
  const what = [s.colour, label].filter(Boolean).join(" ");
  const priceText = s.maxPrice ? ` under ${formatINR(s.maxPrice)}` : "";
  const launchOption = [`Tell me when new ${what} launch${s.maxPrice ? ` under ${formatINR(s.maxPrice)}` : ""}`];

  const inStock = found.filter((p) => stockFor(p) > 0);
  let pool = inStock;
  if (s.maxPrice) pool = pool.filter((p) => p.price <= s.maxPrice!);
  const exact = pool.filter((p) => exactMatch(p, label));
  const inColour = (list: Product[]) => (s.colour ? list.filter((p) => hasColour(p, s.colour!)) : list);
  const mini = (p: Product, why?: string) => toMini(p, { colorName: s.colour ? hasColour(p, s.colour) : undefined, why });

  // Matches exist, but all above the price limit → name the cheapest and offer a price alert
  if (s.maxPrice && exact.length === 0) {
    const over = inColour(inStock.filter((p) => exactMatch(p, label))).sort((a, b) => a.price - b.price);
    if (over.length) {
      const cheapest = over[0];
      return {
        text: `No ${what} under ${formatINR(s.maxPrice)} right now. The lowest-priced one is the ${cheapest.title} at ${formatINR(cheapest.price)}. Want me to tell you when it drops under ${formatINR(s.maxPrice)}?`,
        products: over.slice(0, 4).map((p) => mini(p, "Above your budget")),
        question: { field: "condition", options: [`Tell me when the ${cheapest.title} is under ${formatINR(s.maxPrice)}`] },
        understoodBy: by,
      };
    }
  }

  const exactInColour = inColour(exact);
  if (exactInColour.length) {
    const others = inColour(pool.filter((p) => !exact.includes(p))).slice(0, Math.max(0, 4 - exactInColour.length));
    const n = exactInColour.length;
    return {
      text:
        `${n === 1 ? `We have 1 ${[s.colour, oneOf(label)].filter(Boolean).join(" ")}` : `We have ${n} ${what}${n > 1 && !what.endsWith("s") ? "s" : ""}`}${priceText} in stock.` +
        (others.length ? ` I've added similar styles${s.colour ? ` in ${s.colour}` : ""} below.` : "") +
        ` Open one and I can watch its price or your size.`,
      products: [...exactInColour.slice(0, 4).map((p) => mini(p, "Matches your search")), ...others.map((p) => mini(p, "Similar style"))],
      understoodBy: by,
    };
  }
  if (exact.length && s.colour) {
    return {
      text: `We don't have ${what}${priceText} right now. Here ${exact.length === 1 ? "is the one" : "are the ones"} we have in other colours, or I can tell you when ${s.colour} ones launch.`,
      products: exact.slice(0, 4).map((p) => toMini(p, { why: "Other colour" })),
      question: { field: "condition", options: launchOption },
      understoodBy: by,
    };
  }
  const similar = inColour(pool).slice(0, 4);
  if (similar.length) {
    return {
      text: `I couldn't find ${what}${priceText} exactly. These are the closest matches, or I can tell you when ${what} launch.`,
      products: similar.map((p) => mini(p, "Similar style")),
      question: { field: "condition", options: launchOption },
      understoodBy: by,
    };
  }
  return {
    text: `I couldn't find ${what}${priceText} in the store right now. I can tell you when new ones launch.`,
    question: { field: "condition", options: launchOption },
    understoodBy: by,
  };
}

async function helpReply(userId: string, by: "ai" | "rules"): Promise<AgentReply> {
  const insights = await getShopperInsights(userId).catch(() => null);
  const products = (insights?.proactive ?? []).map((s) => ({ productId: s.productId, slug: s.slug, title: s.title, price: s.price, imageUrl: s.imageUrl, why: s.why }));
  return {
    text: products.length ? `${HELP_TEXT}\n\nFrom your Favourites, I could watch these for you:` : HELP_TEXT,
    products,
    question: insights?.proactive.length ? { field: "condition", options: insights.proactive.map((s) => s.request) } : undefined,
    understoodBy: by,
  };
}

async function askWhichProduct(user: User, text: string, parsed: ParsedRequest, products: Product[], context: ConciergeContext, by: "ai" | "rules"): Promise<AgentReply> {
  const top = products.slice(0, 3);
  const pending: PendingRequest = { text, parsed, missing: "product", options: top.map((p) => p.title), optionIds: top.map((p) => p.id), context, understoodBy: by };
  await setPending(user.id, pending);
  return {
    text: "Which item do you mean?",
    products: top.map((p) => toMini(p)),
    question: { field: "product", options: pending.options },
    understoodBy: by,
  };
}

async function resolvePending(p: PendingRequest, text: string): Promise<{ parsed: ParsedRequest } | null> {
  const t = text.trim().toLowerCase();
  const idx = ["1", "first", "the first one"].includes(t) ? 0 : ["2", "second", "the second one"].includes(t) ? 1 : ["3", "third", "the third one"].includes(t) ? 2 : -1;
  const pick = idx >= 0 ? idx : p.options.findIndex((o) => o.toLowerCase() === t || (t.length > 3 && o.toLowerCase().includes(t)));
  if (p.missing === "product") {
    if (pick < 0 || !p.optionIds?.[pick]) return null;
    return { parsed: { ...p.parsed, productId: p.optionIds[pick], productRef: "named" } };
  }
  if (p.missing === "colour") {
    const colour = p.options.find((o) => o.toLowerCase() === t || t.includes(o.toLowerCase()));
    if (!colour) return null;
    return { parsed: { ...p.parsed, colorName: colour } };
  }
  // missing size
  const size = p.options.find((o) => o.toLowerCase() === t || t === `size ${o.toLowerCase()}` || t.endsWith(` ${o.toLowerCase()}`));
  if (!size) return null;
  return { parsed: { ...p.parsed, size } };
}

// ── Product watch ───────────────────────────────────────────────────────────

async function createProductWatch(user: User, parsed: ParsedRequest, text: string, context: ConciergeContext, by: "ai" | "rules" | "form", channel: AgentChannel): Promise<AgentReply> {
  const product = parsed.productId ? await getProductById(parsed.productId) : null;
  if (!product) {
    return { text: "I couldn't tell which item you mean. Open the product page and tap “Watch this”, or tell me the item's name (for example “the wide high jeans”).", understoodBy: by === "form" ? undefined : by };
  }
  const sizes = allSizes(product);
  const filledFromProfile: string[] = [];
  let size = parsed.size && sizes.includes(parsed.size) ? parsed.size : undefined;
  if (!size && sizes.length === 1 && sizes[0] !== "One Size") size = sizes[0];
  if (!size && context.size && context.productId === product.id && sizes.includes(context.size)) size = context.size;
  let colorName = parsed.colorName ?? undefined;

  // A colour was asked for ("red") but not matched to one of this item's colours
  const askedColour = by === "form" ? null : requestedColour(text);
  if (!colorName && askedColour) {
    const match = hasColour(product, askedColour);
    if (match) colorName = match;
    else if (product.variants.length > 0) {
      const options = product.variants.map((v) => v.colorName);
      const pending: PendingRequest = { text, parsed: { ...parsed, productId: product.id }, missing: "colour", options, context, understoodBy: by === "form" ? "rules" : by };
      await setPending(user.id, pending);
      return {
        text: `The ${product.title} doesn't come in ${askedColour}. It comes in ${options.join(" and ")}. Which colour should I watch?`,
        question: { field: "colour", options },
        products: [toMini(product)],
        understoodBy: by === "form" ? undefined : by,
      };
    }
  }

  // A size was named but this item doesn't come in it (e.g. "M" for waist-sized jeans): ask, don't guess
  if (parsed.size && !size && sizes.length > 1) {
    const numeric = sizes.every((s) => /^\d+$/.test(s));
    const pending: PendingRequest = { text, parsed: { ...parsed, size: null, productId: product.id }, missing: "size", options: sizes, context, understoodBy: by === "form" ? "rules" : by };
    await setPending(user.id, pending);
    return {
      text: `The ${product.title} doesn't come in size ${parsed.size}${numeric ? " – it uses waist sizes" : ""}. Which size should I watch? Sizes: ${sizes.join(", ")}.`,
      question: { field: "size", options: sizes },
      products: [toMini(product, { colorName })],
      understoodBy: by === "form" ? undefined : by,
    };
  }

  let maxPrice = parsed.maxPrice ?? undefined;
  const minDiscountPercent = parsed.minDiscountPercent ?? undefined;
  let anyPriceDrop = Boolean(parsed.anyPriceDrop);
  let needsStock = Boolean(parsed.wantsStock);
  const hasPrice = Boolean(maxPrice || minDiscountPercent || anyPriceDrop);

  // Size: needed to wait for stock. Use the saved size, else ask once.
  if (!size && sizes.length > 1 && (needsStock || hasPrice)) {
    const metrics = await getUserMetrics(user.id);
    const mostChosen = Object.entries(metrics).filter(([k]) => k.startsWith("size_affinity:")).sort((a, b) => Number(b[1]) - Number(a[1]))[0]?.[0]?.slice(14);
    const saved = profileSize(product, user, mostChosen);
    const soldOut = sizes.filter((sz) => stockFor(product, sz, colorName) === 0);
    // For a back-in-stock request, the saved size only fits if it is the one sold out
    if (saved && (!needsStock || soldOut.includes(saved))) {
      size = saved;
      filledFromProfile.push("size");
    } else if (needsStock) {
      if (soldOut.length === 0) {
        return { text: `Good news – the ${product.title}${colorName ? ` in ${colorName}` : ""} is available in every size right now (${formatINR(product.price)}), so there's nothing to wait for.`, products: [toMini(product, { colorName })], understoodBy: by === "form" ? undefined : by };
      }
      const options = [...soldOut, ...sizes.filter((sz) => !soldOut.includes(sz))];
      const pending: PendingRequest = { text, parsed: { ...parsed, productId: product.id }, missing: "size", options, context, understoodBy: by === "form" ? "rules" : by };
      await setPending(user.id, pending);
      return {
        text: `Which size should I watch for the ${product.title}${colorName ? ` in ${colorName}` : ""}? Sold out right now: ${soldOut.join(", ")}.`,
        question: { field: "size", options },
        products: [toMini(product, { colorName })],
        understoodBy: by === "form" ? undefined : by,
      };
    }
  }

  // No condition given: pick the sensible one and say so
  if (!hasPrice && !needsStock) {
    const stockNow = stockFor(product, size, colorName);
    if (stockNow === 0) needsStock = true;
    else anyPriceDrop = true;
  }
  if (maxPrice !== undefined && maxPrice < 1) maxPrice = undefined;

  const now = new Date();
  const watch: Watch = {
    id: newWatchId(),
    userId: user.id,
    kind: "product",
    status: "active",
    channel,
    requestText: text,
    summary: "",
    productId: product.id,
    productSlug: product.slug,
    productTitle: product.title,
    productImageUrl: toMini(product, { size, colorName }).imageUrl,
    colorName,
    size,
    conditions: { maxPrice, minDiscountPercent, anyPriceDrop: anyPriceDrop && !maxPrice && !minDiscountPercent, needsStock },
    priceAtCreation: product.price,
    filledFromProfile,
    understoodBy: by,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + (parsed.durationDays ?? DEFAULT_DAYS) * 86400000).toISOString(),
    alertCount: 0,
  };
  watch.summary = summarise(watch);

  // Is it already true? Then say so instead of waiting.
  const ev = alreadyMet(watch, product);
  if (ev.outcome === "match" && !(watch.conditions.anyPriceDrop && !watch.conditions.needsStock)) {
    return {
      text: `Good news – no need to wait. The ${product.title} is ${formatINR(product.price)} right now${size ? ` and size ${size} is in stock` : ""}${watch.conditions.maxPrice ? `, within your ${formatINR(watch.conditions.maxPrice)} limit` : ""}. Grab it from the product page.`,
      products: [toMini(product, { size, colorName })],
      understoodBy: by === "form" ? undefined : by,
    };
  }

  let products: AgentReply["products"];
  let extra = "";
  if (ev.outcome === "unavailable") {
    // Price is fine but the size is sold out: keep watching for stock, suggest similar now
    watch.lastOutcomeKey = ev.key;
    products = await findSimilar({ product, size, maxPrice, userId: user.id, limit: 3 });
    extra = products.length ? ` ${product.title} is within your price now, but ${size ? `size ${size}` : "it"} is sold out. Meanwhile, these are similar and available:` : "";
  }
  // One live watch per item / colour / size: a new request replaces the old one
  const existing = (await getUserWatches(user.id)).filter(
    (w) => w.kind === "product" && w.productId === product.id && (w.status === "active" || w.status === "paused") && (w.size ?? "") === (size ?? "") && (w.colorName ?? "") === (colorName ?? "")
  );
  for (const old of existing) {
    old.status = "cancelled";
    old.updatedAt = now.toISOString();
    await saveWatch(old);
  }
  const replaced = existing.length ? " (This replaces your earlier watch on the same item.)" : "";
  await saveWatch(watch);
  await recordResponse("watch_created", { userId: user.id, watchId: watch.id, productId: product.id, detail: { channel, understoodBy: by, replaced: existing.length } });
  const prefs = await getPrefs(user.id);
  return {
    text: `${watch.summary}${replaced}${extra}${!extra ? ` Alerts go to your LINEA inbox${prefs.emailAlerts ? " and email" : ""}.` : ""}`,
    watch,
    products,
    understoodBy: by === "form" ? undefined : by,
  };
}

// ── Launch watch ────────────────────────────────────────────────────────────

async function createLaunchWatch(user: User, parsed: ParsedRequest, text: string, by: "ai" | "rules", channel: AgentChannel): Promise<AgentReply> {
  const l = parsed.launch ?? { keywords: [] };
  const keywords = (l.keywords ?? []).filter(Boolean);
  if (!l.department && keywords.length === 0) {
    return { text: "What kind of new styles should I look out for? For example “new linen shirts for men” or “new party dresses for kids under ₹2,500”.", understoodBy: by };
  }
  const now = new Date();
  const watch: Watch = {
    id: newWatchId(),
    userId: user.id,
    kind: "launch",
    status: "active",
    channel,
    requestText: text,
    summary: "",
    launch: { department: l.department ?? undefined, subcategory: l.subcategory ?? undefined, keywords },
    size: parsed.size ?? undefined,
    conditions: { maxPrice: parsed.maxPrice ?? undefined, needsStock: false },
    filledFromProfile: [],
    understoodBy: by,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + (parsed.durationDays ?? 60) * 86400000).toISOString(),
    alertCount: 0,
    notifiedProductIds: [],
  };
  watch.summary = summarise(watch);
  await saveWatch(watch);
  await recordResponse("watch_created", { userId: user.id, watchId: watch.id, detail: { channel, understoodBy: by, kind: "launch" } });
  return { text: `${watch.summary} Alerts go to your LINEA inbox.`, watch, understoodBy: by };
}

// ── Form fallback (used when the AI model is unavailable, and by the API) ────

export async function createWatchFromForm(
  user: User,
  f: { productId: string; size?: string; colorName?: string; maxPrice?: number; minDiscountPercent?: number; anyPriceDrop?: boolean; backInStock?: boolean; days?: number }
): Promise<AgentReply> {
  const parsed: ParsedRequest = {
    intent: "create_watch",
    watchKind: "product",
    productRef: "named",
    productId: f.productId,
    size: f.size ?? null,
    colorName: f.colorName ?? null,
    maxPrice: f.maxPrice ?? null,
    minDiscountPercent: f.minDiscountPercent ?? null,
    anyPriceDrop: Boolean(f.anyPriceDrop),
    wantsStock: Boolean(f.backInStock),
    durationDays: f.days ?? null,
  };
  const desc = [f.maxPrice ? `under ₹${f.maxPrice}` : "", f.minDiscountPercent ? `${f.minDiscountPercent}% off` : "", f.backInStock ? "back in stock" : "", f.size ? `size ${f.size}` : ""].filter(Boolean).join(", ");
  return createProductWatch(user, parsed, `Form: ${desc || "any price drop"}`, {}, "form", "web");
}
