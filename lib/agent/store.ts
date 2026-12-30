import "server-only";
import { getRedis } from "@/lib/redis";
import { newId } from "@/lib/db";
import { agentKeys } from "./keys";
import type { ParsedRequest, Watch, WatchStatus } from "@/types/agent";

// ─────────────────────────────────────────────────────────────────────────────
// Component 3 – Watchlist and Shopper Profile Store (Redis for the prototype)
//
//   hm:agent:watch:{id}                 JSON watch
//   hm:agent:user:{userId}:watches      Set of the shopper's watch ids
//   hm:agent:product:{productId}:watches Set – index used by the trigger engine
//   hm:agent:launch:watches             Set – launch watches (no product yet)
//   hm:agent:user:{userId}:profile      Hash – explicit preferences (email alerts…)
// ─────────────────────────────────────────────────────────────────────────────

export function newWatchId() {
  return newId("wch");
}

export async function saveWatch(watch: Watch): Promise<Watch> {
  const r = getRedis();
  const tx = r.multi();
  tx.set(agentKeys.watch(watch.id), JSON.stringify(watch));
  tx.sadd(agentKeys.userWatches(watch.userId), watch.id);
  tx.sadd(agentKeys.allWatches, watch.id);
  if (watch.kind === "product" && watch.productId) tx.sadd(agentKeys.productWatches(watch.productId), watch.id);
  if (watch.kind === "launch") tx.sadd(agentKeys.launchWatches, watch.id);
  await tx.exec();
  return watch;
}

export async function getWatch(id: string): Promise<Watch | null> {
  const raw = await getRedis().get(agentKeys.watch(id));
  return raw ? (JSON.parse(raw) as Watch) : null;
}

export async function getWatches(ids: string[]): Promise<Watch[]> {
  if (ids.length === 0) return [];
  const docs = await getRedis().mget(...ids.map(agentKeys.watch));
  return docs.filter((d): d is string => Boolean(d)).map((d) => JSON.parse(d) as Watch);
}

export async function getUserWatches(userId: string): Promise<Watch[]> {
  const ids = await getRedis().smembers(agentKeys.userWatches(userId));
  const watches = await getWatches(ids);
  const now = Date.now();
  // Lazily expire watches past their end date
  for (const w of watches) {
    if (w.status === "active" && Date.parse(w.expiresAt) < now) {
      w.status = "expired";
      w.updatedAt = new Date().toISOString();
      await saveWatch(w);
    }
  }
  return watches.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

export async function getAllWatches(): Promise<Watch[]> {
  const ids = await getRedis().smembers(agentKeys.allWatches);
  return (await getWatches(ids)).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

export async function getWatchesForProduct(productId: string): Promise<Watch[]> {
  return getWatches(await getRedis().smembers(agentKeys.productWatches(productId)));
}

export async function getLaunchWatches(): Promise<Watch[]> {
  return getWatches(await getRedis().smembers(agentKeys.launchWatches));
}

export async function setWatchStatus(userId: string, watchId: string, status: WatchStatus): Promise<Watch | null> {
  const w = await getWatch(watchId);
  if (!w || w.userId !== userId) return null;
  w.status = status;
  w.updatedAt = new Date().toISOString();
  if (status === "active") {
    // Re-activating: start a fresh watch period and forget the last alert state
    w.lastOutcomeKey = undefined;
    if (Date.parse(w.expiresAt) < Date.now()) w.expiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
  }
  return saveWatch(w);
}

export async function deleteUserAgentData(userId: string): Promise<void> {
  const r = getRedis();
  const ids = await r.smembers(agentKeys.userWatches(userId));
  const watches = await getWatches(ids);
  const alertIds = await r.lrange(agentKeys.inbox(userId), 0, -1);
  const tx = r.multi();
  for (const w of watches) {
    tx.del(agentKeys.watch(w.id));
    tx.srem(agentKeys.allWatches, w.id);
    tx.srem(agentKeys.launchWatches, w.id);
    if (w.productId) tx.srem(agentKeys.productWatches(w.productId), w.id);
  }
  for (const a of alertIds) {
    tx.del(agentKeys.alert(a));
    tx.lrem(agentKeys.alertsAll, 0, a);
  }
  tx.del(agentKeys.userWatches(userId), agentKeys.inbox(userId), agentKeys.pending(userId));
  await tx.exec();
  // Daily alert counters (frequency limit)
  const sent = await r.keys(agentKeys.dailyCount(userId, "*"));
  if (sent.length) await r.del(...sent);
}

// ── Explicit shopper preferences ────────────────────────────────────────────

export interface ShopperPrefs {
  emailAlerts: boolean;
  email?: string;
}

export async function getPrefs(userId: string): Promise<ShopperPrefs> {
  const h = await getRedis().hgetall(agentKeys.profile(userId));
  return { emailAlerts: h.emailAlerts !== "0", email: h.email || undefined };
}

export async function setPrefs(userId: string, prefs: Partial<ShopperPrefs>): Promise<ShopperPrefs> {
  const fields: Record<string, string> = {};
  if (typeof prefs.emailAlerts === "boolean") fields.emailAlerts = prefs.emailAlerts ? "1" : "0";
  if (prefs.email) fields.email = prefs.email;
  if (Object.keys(fields).length) await getRedis().hset(agentKeys.profile(userId), fields);
  return getPrefs(userId);
}

// ── Pending clarification (the agent asks at most one question) ─────────────

export interface PendingRequest {
  text: string;
  parsed: ParsedRequest;
  missing: "product" | "size" | "colour";
  options: string[];
  /** product ids matching the options when missing === "product" */
  optionIds?: string[];
  context: { productId?: string; colorName?: string; size?: string };
  understoodBy: "ai" | "rules";
}

export async function setPending(userId: string, p: PendingRequest): Promise<void> {
  await getRedis().set(agentKeys.pending(userId), JSON.stringify(p), "EX", 600);
}

export async function takePending(userId: string): Promise<PendingRequest | null> {
  const r = getRedis();
  const raw = await r.get(agentKeys.pending(userId));
  if (!raw) return null;
  await r.del(agentKeys.pending(userId));
  return JSON.parse(raw) as PendingRequest;
}
