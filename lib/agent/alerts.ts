import "server-only";
import { getRedis } from "@/lib/redis";
import { getProductById, getUserById, newId } from "@/lib/db";
import { broadcastInventoryEvent } from "@/lib/inventoryEmitter";
import { formatINR } from "@/lib/catalogConfig";
import type { Product } from "@/types/store";
import type { AgentAlert, AlertType, CatalogueChange, EmailMessage, ProductMini, Watch } from "@/types/agent";
import { AGENT_LIST_MAX, agentKeys } from "./keys";
import { callText } from "./llm";
import { findSimilar, toMini } from "./recommend";
import { getPrefs, saveWatch } from "./store";
import { recordResponse } from "./responses";
import { evaluateLaunchWatch, evaluateProductWatch, type Evaluation } from "./trigger";

// ─────────────────────────────────────────────────────────────────────────────
// Component 11 – Alert Orchestration Service  (+ app and email delivery)
//
//   1. Checks stock one last time (stops alerts for items that sold out again)
//   2. Limits how many alerts a shopper gets per day (optional alerts only –
//      an alert the shopper explicitly asked for is never held back)
//   3. Adds similar items for near misses and sold-out sizes (component 9)
//   4. Writes the message – the AI model only rewords facts; the reason line
//      is always the engine's own rule-written reason
//   5. Delivers to the in-app inbox (always) and the test email inbox (if on)
//   6. Records the delivery for response tracking (component 12)
// ─────────────────────────────────────────────────────────────────────────────

const OPTIONAL_PER_DAY = Number(process.env.AGENT_MAX_OPTIONAL_ALERTS_PER_DAY || 3);
const OPTIONAL_TYPES: AlertType[] = ["near_miss", "substitute"];

const TITLES: Record<AlertType, (p: string) => string> = {
  price_drop: (p) => `Price drop: ${p}`,
  price_and_stock: (p) => `It's time: ${p}`,
  back_in_stock: (p) => `Back in stock: ${p}`,
  new_launch: (p) => `Just launched: ${p}`,
  near_miss: (p) => `Almost there: ${p}`,
  substitute: (p) => `Your price, but not your size: ${p}`,
};

/** Absolute links for email (set AGENT_PUBLIC_URL, e.g. https://linea-fashion-store.vercel.app). */
function siteUrl(path: string): string {
  const base = process.env.AGENT_PUBLIC_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "");
  return `${base.replace(/\/$/, "")}${path}`;
}

function today(): string {
  return new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); // IST day
}

function templateMessage(type: AlertType, w: Watch, p: Product, suggestions: ProductMini[]): string {
  const what = [p.title, w.colorName, w.size ? `size ${w.size}` : ""].filter(Boolean).join(", ");
  switch (type) {
    case "price_drop":
      return `Good news – the ${what} is now ${formatINR(p.price)}. Prices can change again, so have a look while it lasts.`;
    case "price_and_stock":
      return `The ${what} is now ${formatINR(p.price)} and in stock. Everything you asked for is ready.`;
    case "back_in_stock":
      return `The ${what} you were waiting for is back in stock. Popular sizes can go quickly.`;
    case "new_launch":
      return `${p.title} has just arrived at ${formatINR(p.price)}. It fits what you asked me to look out for.`;
    case "near_miss":
      return `The ${p.title} has dropped to ${formatINR(p.price)} – close to your limit, but not quite there. I'll keep watching.${suggestions.length ? " Meanwhile, these similar styles are already within your budget." : ""}`;
    case "substitute":
      return `The ${p.title} has reached your price, but ${w.size ? `size ${w.size}` : "your choice"} is sold out. I'll keep watching for your size.${suggestions.length ? " Here are similar styles available now." : ""}`;
  }
}

async function writeMessage(type: AlertType, w: Watch, p: Product, reason: string, suggestions: ProductMini[]) {
  const fallback = templateMessage(type, w, p, suggestions);
  const ai = await callText({
    system:
      "You write short alert messages for LINEA, a fashion store in India. Write 1-2 friendly sentences in plain English for the shopper. Use ONLY the facts given; never invent prices, sizes, stock, dates or offers. No emojis, no greeting, no sign-off.",
    user: `Alert type: ${type}\nShopper asked: "${w.requestText}"\nFacts: ${reason}\nProduct: ${p.title}, now ${formatINR(p.price)}${p.originalPrice ? `, was ${formatINR(p.originalPrice)}` : ""}.\n${suggestions.length ? `Similar items included: ${suggestions.map((s) => `${s.title} ${formatINR(s.price)}`).join("; ")}` : ""}`,
  });
  // Guard: the AI text must not mention a rupee amount that is not in the facts
  if (ai) {
    const allowed = new Set([p.price, p.originalPrice, w.conditions.maxPrice, ...suggestions.map((s) => s.price)].filter(Boolean).map((n) => String(n)));
    const amounts = (ai.match(/₹\s?[\d,]+/g) ?? []).map((a) => a.replace(/[₹,\s]/g, ""));
    if (amounts.every((a) => allowed.has(a)) && ai.length < 400) return { text: ai, by: "ai" as const };
  }
  return { text: fallback, by: "template" as const };
}

export interface OrchestrationResult {
  delivered: boolean;
  alert?: AgentAlert;
  suppressedBecause?: string;
}

export async function orchestrateAlert(w: Watch, evaluation: Evaluation, change: CatalogueChange | null): Promise<OrchestrationResult> {
  const r = getRedis();
  const type = evaluation.alertType!;

  // 1. Final stock / condition check on fresh data
  const fresh = await getProductById(w.kind === "launch" ? change!.productId : w.productId!);
  if (!fresh) return { delivered: false, suppressedBecause: "product no longer in the catalogue" };
  const recheck = w.kind === "launch" ? evaluateLaunchWatch(w, fresh) : evaluateProductWatch(w, fresh, change ?? undefined);
  if (recheck.outcome !== evaluation.outcome) {
    await recordResponse("alert_suppressed", { userId: w.userId, watchId: w.id, productId: fresh.id, detail: { because: "changed before sending", now: recheck.reason } });
    return { delivered: false, suppressedBecause: `changed before sending: ${recheck.reason}` };
  }

  // 2. Frequency limit for optional alerts
  const dayKey = agentKeys.dailyCount(w.userId, today());
  if (OPTIONAL_TYPES.includes(type)) {
    const sentOptional = Number((await r.hget(dayKey, "optional")) ?? 0);
    if (sentOptional >= OPTIONAL_PER_DAY) {
      await recordResponse("alert_suppressed", { userId: w.userId, watchId: w.id, productId: fresh.id, detail: { because: "daily limit" } });
      return { delivered: false, suppressedBecause: `daily limit of ${OPTIONAL_PER_DAY} optional alerts reached` };
    }
  }

  // 3. Similar items when the wanted item misses
  let suggestions: ProductMini[] = [];
  if (type === "near_miss" || type === "substitute") {
    suggestions = await findSimilar({
      product: fresh,
      size: w.size,
      maxPrice: w.conditions.maxPrice ?? (type === "substitute" ? Math.round(fresh.price * 1.15) : undefined),
      userId: w.userId,
      limit: 3,
    });
  }

  // 4. Message (AI wording, rule reason)
  const message = await writeMessage(type, w, fresh, evaluation.reason, suggestions);

  // 5. Channels
  const prefs = await getPrefs(w.userId);
  const user = await getUserById(w.userId);
  const channels: AgentAlert["channels"] = ["in_app"];
  const email = prefs.email || user?.email;
  if (prefs.emailAlerts && email) channels.push("email");

  const alert: AgentAlert = {
    id: newId("alt"),
    userId: w.userId,
    watchId: w.id,
    type,
    title: TITLES[type](fresh.title),
    message: message.text,
    reason: evaluation.reason,
    product: toMini(fresh, { size: w.size, colorName: w.colorName }),
    suggestions,
    channels,
    writtenBy: message.by,
    changeId: change?.id,
    createdAt: new Date().toISOString(),
  };

  const tx = r.multi();
  tx.set(agentKeys.alert(alert.id), JSON.stringify(alert));
  tx.lpush(agentKeys.inbox(w.userId), alert.id);
  tx.ltrim(agentKeys.inbox(w.userId), 0, 199);
  tx.lpush(agentKeys.alertsAll, alert.id);
  tx.ltrim(agentKeys.alertsAll, 0, AGENT_LIST_MAX - 1);
  tx.hincrby(dayKey, OPTIONAL_TYPES.includes(type) ? "optional" : "requested", 1);
  tx.expire(dayKey, 3 * 86400);
  if (channels.includes("email")) {
    const mail: EmailMessage = {
      id: newId("eml"),
      to: email!,
      userId: w.userId,
      subject: `LINEA · ${alert.title}`,
      text: [
        `Hi ${user?.name?.split(" ")[0] ?? "there"},`,
        "",
        alert.message,
        "",
        `Why you're getting this: ${alert.reason}`,
        `You asked: "${w.requestText}"`,
        "",
        `View it: ${siteUrl(`/products/${fresh.slug}`)}`,
        ...(suggestions.length ? ["", "Similar styles:", ...suggestions.map((s) => `• ${s.title} – ${formatINR(s.price)} (${siteUrl(`/products/${s.slug}`)})`)] : []),
        "",
        `Manage your watches: ${siteUrl("/watchlist")}`,
      ].join("\n"),
      alertId: alert.id,
      sentAt: alert.createdAt,
    };
    tx.lpush(agentKeys.emailOutbox, JSON.stringify(mail));
    tx.ltrim(agentKeys.emailOutbox, 0, AGENT_LIST_MAX - 1);
  }
  await tx.exec();

  // Update the watch: same state never alerts twice; a full match closes the watch
  w.lastOutcomeKey = evaluation.key;
  w.lastAlertAt = alert.createdAt;
  w.alertCount = (w.alertCount ?? 0) + 1;
  w.updatedAt = alert.createdAt;
  if (w.kind === "launch") w.notifiedProductIds = [...(w.notifiedProductIds ?? []), fresh.id];
  else if (evaluation.outcome === "match") w.status = "fulfilled";
  await saveWatch(w);

  // 6. Tracking + real-time inbox badge
  await recordResponse("alert_delivered", { userId: w.userId, alertId: alert.id, watchId: w.id, productId: fresh.id, detail: { type, channels } });
  if (channels.includes("email")) await recordResponse("email_sent", { userId: w.userId, alertId: alert.id, watchId: w.id });
  await broadcastInventoryEvent({ type: "AGENT_ALERT", userId: w.userId, alertId: alert.id });

  return { delivered: true, alert };
}

// ── Inbox reads / shopper responses ─────────────────────────────────────────

export async function getInbox(userId: string, limit = 50): Promise<AgentAlert[]> {
  const r = getRedis();
  const ids = await r.lrange(agentKeys.inbox(userId), 0, limit - 1);
  if (!ids.length) return [];
  const docs = await r.mget(...ids.map(agentKeys.alert));
  return docs.filter((d): d is string => Boolean(d)).map((d) => JSON.parse(d) as AgentAlert);
}

export async function getAllAlerts(limit = 100): Promise<AgentAlert[]> {
  const r = getRedis();
  const ids = await r.lrange(agentKeys.alertsAll, 0, limit - 1);
  if (!ids.length) return [];
  const docs = await r.mget(...ids.map(agentKeys.alert));
  return docs.filter((d): d is string => Boolean(d)).map((d) => JSON.parse(d) as AgentAlert);
}

export async function markAlert(userId: string, alertId: string, action: "opened" | "clicked" | "dismissed"): Promise<AgentAlert | null> {
  const r = getRedis();
  const raw = await r.get(agentKeys.alert(alertId));
  if (!raw) return null;
  const a = JSON.parse(raw) as AgentAlert;
  if (a.userId !== userId) return null;
  const now = new Date().toISOString();
  const field = action === "opened" ? "openedAt" : action === "clicked" ? "clickedAt" : "dismissedAt";
  if (a[field]) return a; // count each response once
  a[field] = now;
  if (action === "clicked" && !a.openedAt) a.openedAt = now;
  await r.set(agentKeys.alert(alertId), JSON.stringify(a));
  await recordResponse(`alert_${action}`, { userId, alertId, watchId: a.watchId, productId: a.product?.productId });
  return a;
}

export async function getEmailOutbox(limit = 50): Promise<EmailMessage[]> {
  const items = await getRedis().lrange(agentKeys.emailOutbox, 0, limit - 1);
  return items.map((i) => JSON.parse(i) as EmailMessage);
}
