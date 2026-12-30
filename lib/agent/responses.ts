import "server-only";
import { getRedis } from "@/lib/redis";
import { agentKeys } from "./keys";
import type { AgentAlert, AgentResponseKind } from "@/types/agent";

// ─────────────────────────────────────────────────────────────────────────────
// Component 12 – Response tracking
//
// Records every alert and what the shopper did with it (opened, clicked,
// dismissed, bought) in the Redis Stream hm:agent:responses, plus running
// counters in hm:agent:funnel for the results and business case.
// ─────────────────────────────────────────────────────────────────────────────

/** Hour of day in India (UTC+5:30). */
export function istHour(iso: string): number {
  return new Date(Date.parse(iso) + 330 * 60000).getUTCHours();
}

const STREAM_MAXLEN = Number(process.env.AGENT_RESPONSES_MAXLEN || 20000);
const ATTRIBUTION_DAYS = 14;

export async function recordResponse(
  kind: AgentResponseKind,
  data: { userId: string; alertId?: string; watchId?: string; productId?: string; detail?: Record<string, unknown> }
): Promise<void> {
  try {
    const r = getRedis();
    await r
      .multi()
      .xadd(
        agentKeys.responses, "MAXLEN", "~", String(STREAM_MAXLEN), "*",
        "kind", kind,
        "userId", data.userId,
        "alertId", data.alertId ?? "",
        "watchId", data.watchId ?? "",
        "productId", data.productId ?? "",
        "detail", JSON.stringify(data.detail ?? {}),
        "ts", new Date().toISOString()
      )
      .hincrby(agentKeys.funnel, kind, 1)
      .exec();
  } catch (err) {
    console.error("[agent:responses]", (err as Error).message);
  }
}

export async function getFunnel(): Promise<Record<string, number>> {
  const h = await getRedis().hgetall(agentKeys.funnel);
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, Number(v)]));
}

/** Hours (0-23, IST) at which this shopper opened alerts – used by the insights engine. */
export async function getOpenHours(userId: string): Promise<number[]> {
  const entries = await getRedis().xrevrange(agentKeys.responses, "+", "-", "COUNT", 2000);
  const hours: number[] = [];
  for (const [, fields] of entries) {
    const f: Record<string, string> = {};
    for (let i = 0; i < fields.length; i += 2) f[fields[i]] = fields[i + 1];
    if (f.userId === userId && (f.kind === "alert_opened" || f.kind === "alert_clicked")) {
      hours.push(istHour(f.ts));
    }
  }
  return hours;
}

/**
 * Called after an order: if the shopper got an alert for any ordered product in
 * the last 14 days, the purchase is attributed to that alert.
 */
export async function attributePurchase(userId: string, productIds: string[], orderId: string): Promise<number> {
  try {
    const r = getRedis();
    const ids = await r.lrange(agentKeys.inbox(userId), 0, 99);
    if (ids.length === 0) return 0;
    const docs = await r.mget(...ids.map(agentKeys.alert));
    const since = Date.now() - ATTRIBUTION_DAYS * 86400000;
    const wanted = new Set(productIds);
    let n = 0;
    for (const raw of docs) {
      if (!raw) continue;
      const a = JSON.parse(raw) as AgentAlert;
      if (a.purchasedAt || Date.parse(a.createdAt) < since) continue;
      const hit = [a.product?.productId, ...a.suggestions.map((s) => s.productId)].find((pid) => pid && wanted.has(pid));
      if (!hit) continue;
      a.purchasedAt = new Date().toISOString();
      await r.set(agentKeys.alert(a.id), JSON.stringify(a));
      await recordResponse("purchased_after_alert", {
        userId, alertId: a.id, watchId: a.watchId, productId: hit,
        detail: { orderId, viaSuggestion: hit !== a.product?.productId },
      });
      n++;
    }
    return n;
  } catch (err) {
    console.error("[agent:attribution]", (err as Error).message);
    return 0;
  }
}
