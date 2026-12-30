import "server-only";
import { getRedis, keys, stockField } from "@/lib/redis";
import { getProductById, getStockSnapshot } from "@/lib/db";
import { broadcastInventoryEvent } from "@/lib/inventoryEmitter";
import type { Product } from "@/types/store";
import type { CatalogueChange, EngineDecision, Watch } from "@/types/agent";
import { AGENT_LIST_MAX, agentKeys } from "./keys";
import { getLaunchWatches, getWatchesForProduct, saveWatch } from "./store";
import { evaluateLaunchWatch, evaluateProductWatch, type Evaluation } from "./trigger";
import { orchestrateAlert } from "./alerts";

// ─────────────────────────────────────────────────────────────────────────────
// Component 7 – Catalogue Change Ingestion   (Redis Stream hm:agent:changes)
//
// Every change in price, stock or launches becomes an event on the stream:
// price_drop · price_rise · back_in_stock · sold_out · stock_change · new_launch
//
// The engine runner reads the stream from its saved cursor (so each event is
// processed exactly once, even across serverless instances – a Redis lock
// keeps one runner at a time) and hands each event to the trigger engine.
//
// The helpers below are the "retailer side" of the prototype: they change the
// Redis catalogue the same way a retailer's systems would, then publish the
// event. The planned-change script and the Agent Lab use them.
// ─────────────────────────────────────────────────────────────────────────────

const STREAM_MAXLEN = Number(process.env.AGENT_CHANGES_MAXLEN || 10000);

function fieldsToChange(id: string, fields: string[]): CatalogueChange {
  const f: Record<string, string> = {};
  for (let i = 0; i < fields.length; i += 2) f[fields[i]] = fields[i + 1];
  const change = JSON.parse(f.data) as CatalogueChange;
  return { ...change, id };
}

export async function ingestChange(change: Omit<CatalogueChange, "at"> & { at?: string }): Promise<string> {
  const full: CatalogueChange = { ...change, at: change.at ?? new Date().toISOString() };
  const id = await getRedis().xadd(
    agentKeys.changes, "MAXLEN", "~", String(STREAM_MAXLEN), "*",
    "type", full.type, "productId", full.productId, "data", JSON.stringify(full)
  );
  return id as string;
}

export async function getRecentChanges(limit = 50): Promise<CatalogueChange[]> {
  const entries = await getRedis().xrevrange(agentKeys.changes, "+", "-", "COUNT", limit);
  return entries.map(([id, fields]) => fieldsToChange(id, fields));
}

export async function getRecentDecisions(limit = 100): Promise<EngineDecision[]> {
  const items = await getRedis().lrange(agentKeys.decisions, 0, limit - 1);
  return items.map((i) => JSON.parse(i) as EngineDecision);
}

// ── Engine runner ───────────────────────────────────────────────────────────

async function decide(change: CatalogueChange, product: Product, w: Watch): Promise<EngineDecision> {
  const base = { changeId: change.id!, changeType: change.type, productId: change.productId, watchId: w.id, userId: w.userId, at: new Date().toISOString() };
  if (w.status !== "active") return { ...base, outcome: "skipped", reason: `Watch is ${w.status}.` };
  if (Date.parse(w.expiresAt) < Date.now()) {
    w.status = "expired";
    await saveWatch(w);
    return { ...base, outcome: "skipped", reason: "Watch has ended (past its end date)." };
  }
  const ev: Evaluation = w.kind === "launch" ? evaluateLaunchWatch(w, product) : evaluateProductWatch(w, product, change);
  if (ev.outcome === "no_match" || ev.outcome === "skipped") return { ...base, outcome: ev.outcome, reason: ev.reason };
  if (ev.key === w.lastOutcomeKey) return { ...base, outcome: "skipped", reason: `Same state already alerted (${ev.reason})` };
  const res = await orchestrateAlert(w, ev, change);
  return { ...base, outcome: ev.outcome, alertType: ev.alertType, reason: ev.reason, delivered: res.delivered, suppressedBecause: res.suppressedBecause, alertId: res.alert?.id };
}

async function processOne(change: CatalogueChange): Promise<EngineDecision[]> {
  const product = await getProductById(change.productId);
  if (!product) return [];
  let watches: Watch[] = [];
  if (change.type === "new_launch") watches = await getLaunchWatches();
  else if (change.type === "price_drop" || change.type === "back_in_stock" || change.type === "stock_change" || change.type === "price_rise") {
    watches = await getWatchesForProduct(change.productId);
  } // sold_out: recorded on the stream; nothing to tell anyone
  const decisions: EngineDecision[] = [];
  for (const w of watches) decisions.push(await decide(change, product, w));
  return decisions;
}

/** Drains new events from the stream. Safe to call any number of times. */
export async function processPendingChanges(): Promise<EngineDecision[]> {
  const r = getRedis();
  const lockId = `${process.pid}-${Math.random()}`;
  // One runner at a time. Wait up to ~6 s for a busy runner to finish, then
  // take over so this caller's new event is never left unprocessed.
  let got = false;
  for (let i = 0; i < 30 && !got; i++) {
    got = (await r.set(agentKeys.engineLock, lockId, "PX", 20000, "NX")) === "OK";
    if (!got) await new Promise((res) => setTimeout(res, 200));
  }
  if (!got) return [];
  const all: EngineDecision[] = [];
  try {
    for (let round = 0; round < 20; round++) {
      const cursor = (await r.get(agentKeys.changesCursor)) ?? "0-0";
      const entries = await r.xrange(agentKeys.changes, `(${cursor}`, "+", "COUNT", 50);
      if (!entries.length) break;
      for (const [id, fields] of entries) {
        const change = fieldsToChange(id, fields);
        let decisions: EngineDecision[] = [];
        try {
          decisions = await processOne(change);
        } catch (err) {
          console.error("[agent:engine] change failed", id, err);
        }
        if (decisions.length) {
          const tx = r.multi();
          for (const d of decisions) tx.lpush(agentKeys.decisions, JSON.stringify(d));
          tx.ltrim(agentKeys.decisions, 0, AGENT_LIST_MAX * 2 - 1);
          await tx.exec();
        }
        await r.set(agentKeys.changesCursor, id);
        all.push(...decisions);
      }
    }
  } finally {
    if ((await r.get(agentKeys.engineLock)) === lockId) await r.del(agentKeys.engineLock);
  }
  return all;
}

/** Publishes a change and runs the engine straight away (no background worker needed on Vercel). */
export async function publishAndProcess(change: Omit<CatalogueChange, "at">): Promise<{ changeId: string; decisions: EngineDecision[] }> {
  const changeId = await ingestChange(change);
  const decisions = await processPendingChanges();
  return { changeId, decisions: decisions.filter((d) => d.changeId === changeId) };
}

// ── Retailer-side catalogue edits (used by the planned-change script & lab) ──

async function saveProductDoc(p: Product) {
  await getRedis().set(keys.product(p.slug), JSON.stringify(p));
}

export async function changePrice(productId: string, newPrice: number, source: CatalogueChange["source"], saleName?: string) {
  const p = await getProductById(productId);
  if (!p) throw new Error(`Unknown product ${productId}`);
  const price = Math.max(1, Math.round(newPrice));
  const oldPrice = p.price;
  if (price === oldPrice) return { changeId: null, decisions: [] as EngineDecision[], product: p };
  const listPrice = p.originalPrice ?? p.price;
  const updated: Product = {
    ...p,
    price,
    isSale: price < listPrice,
    originalPrice: price < listPrice ? listPrice : undefined,
    memberPrice: Math.round((price * 0.9) / 10) * 10 - 1,
  };
  await saveProductDoc(updated);
  await broadcastInventoryEvent({ type: "PRICE_UPDATE", productId, slug: p.slug, price, originalPrice: updated.originalPrice });
  const res = await publishAndProcess({
    type: price < oldPrice ? "price_drop" : "price_rise",
    productId, productTitle: p.title, oldPrice, newPrice: price, saleName, source,
  });
  return { ...res, product: updated };
}

export async function changeStock(productId: string, colorName: string, size: string, newStock: number, source: CatalogueChange["source"]) {
  const p = await getProductById(productId);
  if (!p) throw new Error(`Unknown product ${productId}`);
  const v = p.variants.find((x) => x.colorName === colorName);
  if (!v || !v.sizes.some((s) => s.size === size)) throw new Error(`${p.title} has no ${colorName} / ${size}`);
  const r = getRedis();
  const field = stockField(colorName, size);
  const oldStock = Math.max(0, parseInt((await r.hget(keys.stock(productId), field)) ?? "0", 10) || 0);
  const qty = Math.max(0, Math.round(newStock));
  await r.multi().hset(keys.stock(productId), field, qty).hincrby(keys.stock(productId), "total", qty - oldStock).exec();
  const snap = await getStockSnapshot(productId);
  if (snap) await broadcastInventoryEvent({ type: "STOCK_UPDATE", ...snap });
  const type = oldStock === 0 && qty > 0 ? "back_in_stock" : oldStock > 0 && qty === 0 ? "sold_out" : "stock_change";
  return publishAndProcess({ type, productId, productTitle: p.title, colorName, size, oldStock, newStock: qty, source });
}

export async function launchProduct(product: Product, source: CatalogueChange["source"]) {
  const r = getRedis();
  const tx = r.multi();
  tx.set(keys.product(product.slug), JSON.stringify(product));
  tx.set(keys.productById(product.id), product.slug);
  tx.sadd(keys.productsAll, product.id);
  tx.sadd(keys.dept(product.department), product.id);
  const stockHash: Record<string, number> = { total: product.totalStock };
  for (const v of product.variants) for (const s of v.sizes) stockHash[stockField(v.colorName, s.size)] = s.stock;
  tx.del(keys.stock(product.id));
  tx.hset(keys.stock(product.id), stockHash);
  tx.sadd(agentKeys.launchedProducts, product.id);
  await tx.exec();
  return publishAndProcess({ type: "new_launch", productId: product.id, productTitle: product.title, newPrice: product.price, source });
}

/** Called after a real order: records sell-outs on the change stream. */
export async function recordOrderStockChanges(lines: { productId: string; colorName: string; size: string; quantity: number }[]) {
  try {
    const r = getRedis();
    for (const l of lines) {
      const now = parseInt((await r.hget(keys.stock(l.productId), stockField(l.colorName, l.size))) ?? "0", 10) || 0;
      if (now === 0) {
        await ingestChange({ type: "sold_out", productId: l.productId, colorName: l.colorName, size: l.size, oldStock: l.quantity, newStock: 0, source: "order" });
      }
    }
    await processPendingChanges();
  } catch (err) {
    console.error("[agent:orders]", (err as Error).message);
  }
}
