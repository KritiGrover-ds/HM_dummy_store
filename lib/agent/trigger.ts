import { formatINR, subcategoryMatches } from "@/lib/catalogConfig";
import type { Product } from "@/types/store";
import type { AlertType, CatalogueChange, EngineOutcome, Watch } from "@/types/agent";

// ─────────────────────────────────────────────────────────────────────────────
// Component 8 – Monitoring and Trigger Engine (fixed rules, no AI)
//
// For each change, every affected watch gets one decision:
//   match        – all of the shopper's conditions hold          → alert
//   near_miss    – price fell to within 10% of their limit       → alert + similar items
//   unavailable  – price condition met but their size is sold out → alert + similar items
//   no_match     – nothing to tell the shopper
// Each decision carries a rule-written reason, so every alert is explainable.
// Pure functions: no Redis, no AI – easy to test against planned changes.
// ─────────────────────────────────────────────────────────────────────────────

export const NEAR_MISS_BAND = 0.1; // within 10% above the shopper's price limit

export interface Evaluation {
  outcome: EngineOutcome;
  alertType?: AlertType;
  reason: string;
  /** State fingerprint – the same state never alerts twice. */
  key: string;
  stock: number;
}

function sizeLabel(w: Watch): string {
  if (w.colorName && w.size) return `${w.colorName} in size ${w.size}`;
  return w.colorName ?? (w.size ? `size ${w.size}` : "the item");
}

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/** "men linen shirt" → "linen shirts for Men" */
export function launchPhrase(l: { department?: string; keywords: string[] }): string {
  const kw = [...l.keywords];
  if (kw.length) {
    const last = kw[kw.length - 1];
    if (/(ss|sh|ch|x)$/.test(last)) kw[kw.length - 1] = `${last}es`;
    else if (!/s$/.test(last)) kw[kw.length - 1] = `${last}s`;
  }
  const dept = l.department ? ({ ladies: "Ladies", men: "Men", kids: "Kids", baby: "Baby", home: "LINEA HOME", sport: "Sport" } as Record<string, string>)[l.department] ?? l.department : "";
  if (!kw.length) return `${dept} styles`.trim();
  return `${kw.join(" ")}${dept ? ` for ${dept}` : ""}`;
}

export function stockForWatch(w: Watch, p: Product): number {
  let total = 0;
  for (const v of p.variants) {
    if (w.colorName && v.colorName.toLowerCase() !== w.colorName.toLowerCase()) continue;
    for (const s of v.sizes) if (!w.size || s.size === w.size) total += s.stock;
  }
  return total;
}

/** Price at which a percentage watch is met. */
export function discountTarget(w: Watch): number | undefined {
  if (!w.conditions.minDiscountPercent || !w.priceAtCreation) return undefined;
  return Math.floor(w.priceAtCreation * (1 - w.conditions.minDiscountPercent / 100));
}

function priceRule(w: Watch, price: number): { has: boolean; ok: boolean; limit?: number; text: string } {
  const c = w.conditions;
  if (typeof c.maxPrice === "number") {
    return { has: true, ok: price <= c.maxPrice, limit: c.maxPrice, text: `your ${formatINR(c.maxPrice)} limit` };
  }
  const dt = discountTarget(w);
  if (dt !== undefined) {
    return { has: true, ok: price <= dt, limit: dt, text: `${c.minDiscountPercent}% off (${formatINR(dt)} or less)` };
  }
  if (c.anyPriceDrop && w.priceAtCreation) {
    return { has: true, ok: price < w.priceAtCreation, limit: w.priceAtCreation - 1, text: `a drop below ${formatINR(w.priceAtCreation)}` };
  }
  return { has: false, ok: true, text: "" };
}

export function evaluateProductWatch(w: Watch, p: Product, change?: CatalogueChange): Evaluation {
  const price = p.price;
  const stock = stockForWatch(w, p);
  const stockOk = stock > 0;
  const pr = priceRule(w, price);
  const needsStock = w.conditions.needsStock || Boolean(w.size);
  const key = (o: string) => `${o}:${price}:${stockOk ? 1 : 0}`;
  const was = change?.oldPrice && change.oldPrice !== price ? ` from ${formatINR(change.oldPrice)}` : "";
  const stockText = stockOk ? `${sizeLabel(w)} is in stock (${stock} left)` : `${sizeLabel(w)} is sold out`;

  const stockConditionOk = !needsStock || stockOk;
  if (pr.ok && stockConditionOk) {
    // Every condition holds. A pure price watch on a fully sold-out product is not a match.
    if (!stockOk && p.totalStock <= 0) {
      return { outcome: "no_match", reason: `Price is ${formatINR(price)}, but the item is sold out everywhere.`, key: key("no"), stock };
    }
    if (pr.has && w.conditions.needsStock) {
      return { outcome: "match", alertType: "price_and_stock", key: key("match"), stock,
        reason: `Price is now ${formatINR(price)}${was}, which meets ${pr.text}, and ${stockText}.` };
    }
    if (pr.has) {
      return { outcome: "match", alertType: "price_drop", key: key("match"), stock,
        reason: `Price fell${was} to ${formatINR(price)}, which meets ${pr.text}.${stockOk && w.size ? ` ${cap(stockText)}.` : ""}` };
    }
    return { outcome: "match", alertType: "back_in_stock", key: key("match"), stock, reason: `${cap(sizeLabel(w))} is back in stock (${stock} left).` };
  }

  if (pr.has && pr.ok && !stockOk) {
    return { outcome: "unavailable", alertType: "substitute", key: key("unavail"), stock,
      reason: `Price is now ${formatINR(price)}${was}, which meets ${pr.text}, but ${stockText}.` };
  }

  if (pr.has && !pr.ok && pr.limit && price <= pr.limit * (1 + NEAR_MISS_BAND) && (!needsStock || stockOk) && change?.type === "price_drop" && change.productId === p.id) {
    return { outcome: "near_miss", alertType: "near_miss", key: key("near"), stock,
      reason: `Price fell${was} to ${formatINR(price)}, just ${formatINR(price - pr.limit)} above ${pr.text}.` };
  }

  const why = pr.has && !pr.ok ? `Price ${formatINR(price)} does not meet ${pr.text}.` : `${cap(stockText)}.`;
  return { outcome: "no_match", reason: why, key: key("no"), stock };
}

export function evaluateLaunchWatch(w: Watch, p: Product): Evaluation {
  const l = w.launch ?? { keywords: [] };
  const fails: string[] = [];
  if (l.department && p.department !== l.department) fails.push(`department is ${p.department}, not ${l.department}`);
  if (l.subcategory && !subcategoryMatches(p.subcategory, l.subcategory) && p.subcategory.toLowerCase() !== l.subcategory.toLowerCase()) {
    fails.push(`category is ${p.subcategory}`);
  }
  const hay = [p.title, p.subcategory, p.composition, p.fit, p.description, ...p.tags].join(" ").toLowerCase();
  const missing = l.keywords.filter((k) => !hay.includes(k.toLowerCase().replace(/s$/, "")));
  if (missing.length) fails.push(`does not mention ${missing.join(", ")}`);
  if (typeof w.conditions.maxPrice === "number" && p.price > w.conditions.maxPrice) fails.push(`${formatINR(p.price)} is above ${formatINR(w.conditions.maxPrice)}`);
  const stock = w.size ? p.variants.reduce((s, v) => s + (v.sizes.find((x) => x.size === w.size)?.stock ?? 0), 0) : p.totalStock;
  if (w.size && stock <= 0) fails.push(`size ${w.size} is not available`);
  if ((w.notifiedProductIds ?? []).includes(p.id)) {
    return { outcome: "skipped", reason: "Already told the shopper about this launch.", key: `launch:${p.id}`, stock };
  }
  if (fails.length) return { outcome: "no_match", reason: `New launch ${p.title}: ${fails.join("; ")}.`, key: `launch-no:${p.id}`, stock };
  const what = `new ${launchPhrase(l)}`;
  return {
    outcome: "match",
    alertType: "new_launch",
    key: `launch:${p.id}`,
    stock,
    reason: `New launch ${p.title} (${formatINR(p.price)}) matches your request for ${what}${w.conditions.maxPrice ? ` under ${formatINR(w.conditions.maxPrice)}` : ""}${w.size ? `, in size ${w.size}` : ""}.`,
  };
}

/** Does the watch's condition already hold right now? (used when the watch is created) */
export function alreadyMet(w: Watch, p: Product): Evaluation {
  return evaluateProductWatch(w, p);
}
