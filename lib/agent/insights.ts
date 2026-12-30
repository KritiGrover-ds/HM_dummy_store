import "server-only";
import { getProductsByIds, getUserById, getUserMetrics, getUserOrders, getWishlist } from "@/lib/db";
import { formatINR } from "@/lib/catalogConfig";
import type { ProactiveSuggestion, ShopperInsights } from "@/types/agent";
import { getPrefs, getUserWatches } from "./store";
import { getOpenHours, istHour } from "./responses";
import { bestVariant, stockFor } from "./recommend";

// ─────────────────────────────────────────────────────────────────────────────
// Component 10 – Shopper Insights Engine (simple, explainable statistics)
//
// Learns each shopper's habits from what the store already logs
// (hm:user:{id}:metrics affinities, orders, wishlist) and from alert responses:
//   sizes, typical budget, favourite departments / categories / colours,
//   price sensitivity, and the hour they usually open alerts.
// It also suggests watches before the shopper asks (proactive suggestions).
// ─────────────────────────────────────────────────────────────────────────────

function topKeys(metrics: Record<string, unknown>, prefix: string, n = 3): string[] {
  return Object.entries(metrics)
    .filter(([k]) => k.startsWith(prefix))
    .map(([k, v]) => [k.slice(prefix.length), Number(v) || 0] as const)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k]) => k);
}

function mode(nums: number[]): number | undefined {
  if (!nums.length) return undefined;
  const c = new Map<number, number>();
  nums.forEach((n) => c.set(n, (c.get(n) ?? 0) + 1));
  return [...c.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

export async function getShopperInsights(userId: string): Promise<ShopperInsights> {
  const [user, metrics, orders, watches, prefs, openHours, wishlistIds] = await Promise.all([
    getUserById(userId),
    getUserMetrics(userId),
    getUserOrders(userId, 30),
    getUserWatches(userId),
    getPrefs(userId),
    getOpenHours(userId),
    getWishlist(userId),
  ]);
  const m = metrics as Record<string, unknown>;

  // Sizes: saved sizes first, then the size they pick most often
  const mostChosen = topKeys(m, "size_affinity:", 1)[0];

  // Budget: average unit price of items bought; else average price of items viewed
  const bought = orders.flatMap((o) => o.items);
  let budget: ShopperInsights["budget"];
  if (bought.length) {
    const avg = bought.reduce((s, i) => s + i.unitPrice * i.quantity, 0) / bought.reduce((s, i) => s + i.quantity, 0);
    budget = { typical: Math.round(avg / 50) * 50, basis: `average price of ${bought.length} item(s) bought` };
  } else if (Number(m.product_views) > 0 && Number(m.price_signal_sum) > 0) {
    budget = { typical: Math.round(Number(m.price_signal_sum) / Number(m.product_views) / 50) * 50, basis: "average price of items viewed" };
  }

  // Price sensitivity: how many of their watches are about price
  const priceWatches = watches.filter((w) => w.conditions.maxPrice || w.conditions.minDiscountPercent || w.conditions.anyPriceDrop).length;
  let priceSensitivity: ShopperInsights["priceSensitivity"] = "unknown";
  if (watches.length >= 1) {
    const share = priceWatches / watches.length;
    priceSensitivity = share >= 0.67 ? "high" : share >= 0.34 ? "medium" : "low";
  }

  const hour = mode(openHours);
  let bestHour: ShopperInsights["bestHour"];
  if (hour !== undefined) bestHour = { hour, basis: `opened ${openHours.length} alert(s), most often around this hour` };
  else if (typeof m.last_event_at === "string" && m.last_event_at) {
    bestHour = { hour: istHour(m.last_event_at), basis: "time of last visit (not enough alert history yet)" };
  }

  // Proactive suggestions from the wishlist: their size sold out, or above budget
  const proactive: ProactiveSuggestion[] = [];
  const watchedIds = new Set(watches.filter((w) => w.status === "active").map((w) => w.productId));
  const wish = await getProductsByIds(wishlistIds.filter((id) => !watchedIds.has(id)));
  for (const p of wish) {
    const sizes = Array.from(new Set(p.variants.flatMap((v) => v.sizes.map((s) => s.size))));
    const mySize = [user?.savedSizes?.top, user?.savedSizes?.bottom, mostChosen].find((s) => s && sizes.includes(s));
    const img = bestVariant(p, mySize).imageUrl;
    if (mySize && stockFor(p, mySize) === 0) {
      proactive.push({ productId: p.id, slug: p.slug, title: p.title, imageUrl: img, price: p.price,
        request: `Tell me when the ${p.title} is back in size ${mySize}`, why: `You saved it, and your size ${mySize} is sold out.` });
    } else if (budget && p.price > budget.typical * 1.15) {
      const target = Math.round((budget.typical * 1.1) / 100) * 100 - 1;
      proactive.push({ productId: p.id, slug: p.slug, title: p.title, imageUrl: img, price: p.price,
        request: `Tell me when the ${p.title} is under ${formatINR(target + 1)}${mySize ? ` in size ${mySize}` : ""}`,
        why: `You saved it, and at ${formatINR(p.price)} it is above what you usually spend (${formatINR(budget.typical)}).` });
    } else if (!p.isSale) {
      proactive.push({ productId: p.id, slug: p.slug, title: p.title, imageUrl: img, price: p.price,
        request: `Tell me when the ${p.title} drops in price${mySize ? ` in size ${mySize}` : ""}`,
        why: "You saved it. I can tell you the moment it goes on sale." });
    }
    if (proactive.length >= 3) break;
  }

  return {
    userId,
    sizes: { top: user?.savedSizes?.top || undefined, bottom: user?.savedSizes?.bottom || undefined, mostChosen },
    budget,
    favouriteDepartments: topKeys(m, "dept_affinity:"),
    favouriteCategories: topKeys(m, "subcat_affinity:"),
    favouriteColours: topKeys(m, "color_affinity:"),
    priceSensitivity,
    bestHour,
    emailAlerts: prefs.emailAlerts,
    activity: {
      productViews: Number(m.product_views) || 0,
      purchases: Number(m.purchases) || 0,
      watches: watches.length,
      alertsOpened: openHours.length,
    },
    proactive,
  };
}
