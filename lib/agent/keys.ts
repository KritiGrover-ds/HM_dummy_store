import "server-only";

// ─────────────────────────────────────────────────────────────────────────────
// Shopping Agent keyspace (all under hm:agent:*). The store's own keys are
// untouched, and the catalogue re-seed never deletes these.
// ─────────────────────────────────────────────────────────────────────────────

export const agentKeys = {
  // C3. Watchlist & shopper profile store
  watch: (id: string) => `hm:agent:watch:${id}`,
  userWatches: (userId: string) => `hm:agent:user:${userId}:watches`,
  productWatches: (productId: string) => `hm:agent:product:${productId}:watches`,
  launchWatches: "hm:agent:launch:watches",
  allWatches: "hm:agent:watches:all",
  profile: (userId: string) => `hm:agent:user:${userId}:profile`,
  pending: (userId: string) => `hm:agent:user:${userId}:pending`,
  lastSearch: (userId: string) => `hm:agent:user:${userId}:lastsearch`, // short-term chat memory for follow-ups

  // C7. Catalogue change ingestion
  changes: "hm:agent:changes", // Redis Stream
  changesCursor: "hm:agent:changes:cursor",
  engineLock: "hm:agent:engine:lock",
  launchedProducts: "hm:agent:launched", // Set of launched product ids

  // D8. Engine decisions (explainability log)
  decisions: "hm:agent:decisions", // List of JSON, newest first

  // E11. Alerts & delivery
  alert: (id: string) => `hm:agent:alert:${id}`,
  inbox: (userId: string) => `hm:agent:user:${userId}:inbox`,
  alertsAll: "hm:agent:alerts:all",
  dailyCount: (userId: string, day: string) => `hm:agent:user:${userId}:sent:${day}`,
  emailOutbox: "hm:agent:email:outbox",

  // F12. Response tracking
  responses: "hm:agent:responses", // Redis Stream
  funnel: "hm:agent:funnel", // Hash of counters

  // Lab
  scenarioState: "hm:agent:lab:scenario",
  simUsers: "hm:agent:lab:simusers",
};

export const AGENT_LIST_MAX = 500;
