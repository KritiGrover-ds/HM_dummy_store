import "server-only";
import { randomBytes } from "crypto";
import { getRedis, keys } from "@/lib/redis";
import { getProductById, queryProducts } from "@/lib/db";
import { seedDatabase } from "@/lib/seedData";
import { broadcastInventoryEvent } from "@/lib/inventoryEmitter";
import type { Product, User } from "@/types/store";
import type { AlertType, EngineDecision } from "@/types/agent";
import { agentKeys } from "./keys";
import { changePrice, changeStock, launchProduct } from "./changes";
import { handleShopperMessage } from "./capture";
import { deleteUserAgentData, getWatch } from "./store";
import { getAllAlerts } from "./alerts";

// ─────────────────────────────────────────────────────────────────────────────
// Planned catalogue changes + simulated shoppers  (report, section 5)
//
// Because every change is planned, the right alerts are known in advance. The
// scenario creates four simulated shoppers (bargain hunter, size waiter, trend
// follower, regular), sets up their watches in plain language, applies the
// changes one by one, and checks the agent sent exactly the expected alerts.
// ─────────────────────────────────────────────────────────────────────────────

export const SIM_SHOPPERS = [
  { id: "usr_sim_bargain", name: "Riya Mehta", persona: "Bargain hunter", savedSizes: { top: "M", bottom: "30", shoe: "UK 5" } },
  { id: "usr_sim_size", name: "Kabir Rao", persona: "Size waiter", savedSizes: { top: "XS", bottom: "28", shoe: "UK 7" } },
  { id: "usr_sim_trend", name: "Zara Khan", persona: "Trend follower", savedSizes: { top: "S", bottom: "28", shoe: "UK 4" } },
  { id: "usr_sim_regular", name: "Meera Iyer", persona: "Regular", savedSizes: { top: "L", bottom: "32", shoe: "UK 6" } },
] as const;

type SimId = (typeof SIM_SHOPPERS)[number]["id"];

interface SimWatch {
  user: SimId;
  text: string;
  productId?: string; // the product page the shopper is on ("Watch this")
}

export const SIM_WATCHES: SimWatch[] = [
  { user: "usr_sim_bargain", productId: "prd_016", text: "Tell me when these are under ₹2,000 in size 30" },
  { user: "usr_sim_bargain", productId: "prd_014", text: "Let me know when this is 20% off, size M" },
  { user: "usr_sim_bargain", productId: "prd_018", text: "Tell me when this is under ₹1,600 in Champagne, size XS" },
  { user: "usr_sim_size", productId: "prd_011", text: "I want this in Grey Marl, size XS – tell me when it's back in stock" },
  { user: "usr_sim_size", productId: "prd_053", text: "Notify me when the Off White one is back in stock" },
  { user: "usr_sim_trend", text: "Alert me when new linen shirts for men launch" },
  { user: "usr_sim_trend", text: "Tell me when new party dresses for kids arrive under ₹2,500" },
  { user: "usr_sim_regular", productId: "prd_028", text: "Watch this for me – under ₹2,000 in size 32" },
  { user: "usr_sim_regular", productId: "prd_055", text: "Tell me if this goes on sale" },
];

// ── New products that "launch" during the test ──────────────────────────────

async function buildLaunch(def: {
  id: string; slug: string; title: string; department: Product["department"]; subcategory: string; price: number;
  description: string; composition: string; fit: string; photoFrom: string; colors: [string, string][]; sizes: string[];
}): Promise<Product> {
  const src = await getProductById(def.photoFrom);
  const img = src?.variants.map((v) => v.imageUrl) ?? [];
  const gallery = src?.variants[0]?.galleryImages ?? [];
  const variants = def.colors.map(([colorName, colorHex], i) => ({
    colorName,
    colorHex,
    imageUrl: img[i % Math.max(1, img.length)] ?? gallery[0] ?? "",
    hoverImageUrl: gallery[(i + 1) % Math.max(1, gallery.length)] ?? "",
    galleryImages: gallery,
    sizes: def.sizes.map((size, si) => ({ size, stock: 6 + ((si + i) % 4) * 3 })),
  }));
  const totalStock = variants.reduce((s, v) => s + v.sizes.reduce((a, x) => a + x.stock, 0), 0);
  return {
    id: def.id,
    slug: def.slug,
    articleNumber: `19${def.id.replace(/\D/g, "").padStart(8, "0")}`.slice(0, 10),
    title: def.title,
    department: def.department,
    subcategory: def.subcategory,
    description: def.description,
    fit: def.fit,
    composition: def.composition,
    care: "Machine wash at 30°C. Do not tumble dry.",
    price: def.price,
    memberPrice: Math.round((def.price * 0.9) / 10) * 10 - 1,
    isSale: false,
    isNewArrival: true,
    isConscious: def.composition.toLowerCase().includes("linen") || def.composition.toLowerCase().includes("organic"),
    bestsellerRank: 999,
    rating: 4.6,
    reviewCount: 0,
    createdAt: new Date().toISOString(),
    primaryImageUrl: variants[0].imageUrl,
    hoverImageUrl: variants[0].hoverImageUrl,
    variants,
    totalStock,
    tags: [def.department, def.subcategory, def.fit, ...def.colors.map((c) => c[0]), "new"].map((t) => t.toLowerCase()),
  };
}

export const LAUNCHES = {
  linenShirt: () =>
    buildLaunch({
      id: "prd_l01", slug: "linen-resort-shirt-new-season", title: "Linen Resort Shirt", department: "men", subcategory: "Linen & Casual Shirts",
      price: 1999, description: "New season resort shirt in breathable pure linen with a camp collar and a relaxed, boxy fit.",
      composition: "100% linen", fit: "Relaxed fit", photoFrom: "prd_023", colors: [["Off White", "#f4f1e8"], ["Sage Green", "#9caf88"]], sizes: ["XS", "S", "M", "L", "XL"],
    }),
  partyDress: () =>
    buildLaunch({
      id: "prd_l02", slug: "sequin-bow-party-dress-kids", title: "Sequin Bow Party Dress", department: "kids", subcategory: "Party Edit 9-14Y",
      price: 2199, description: "Festive party dress with a sequinned bodice, tulle skirt and a satin bow at the back.",
      composition: "Shell: 100% polyester. Lining: 100% cotton", fit: "Regular fit", photoFrom: "prd_037", colors: [["Gold", "#c9a227"], ["Navy Blue", "#1f2a44"]], sizes: ["8-10Y", "10-12Y", "12-14Y"],
    }),
};

// ── Scenario steps ──────────────────────────────────────────────────────────

export interface ScenarioStep {
  label: string;
  run: () => Promise<{ changeIds: (string | null)[] }>;
  expected: { user: SimId; type: AlertType }[];
}

const drop = (id: string, price: number) => async () => ({ changeIds: [(await changePrice(id, price, "script")).changeId] });

async function saleOnSubcategory(subcategory: string, percent: number) {
  const { products } = await queryProducts({ subcategory });
  const ids: (string | null)[] = [];
  for (const p of products) {
    const newPrice = Math.round((p.price * (1 - percent / 100)) / 100) * 100 - 1;
    ids.push((await changePrice(p.id, newPrice, "script", `${subcategory} ${percent}% off`)).changeId);
  }
  return { changeIds: ids };
}

export const SCENARIO: ScenarioStep[] = [
  { label: "Price drop: Wide High Jeans ₹2,299 → ₹1,899", run: drop("prd_016", 1899), expected: [{ user: "usr_sim_bargain", type: "price_drop" }] },
  { label: "Price drop: Baggy Jeans ₹2,499 → ₹2,149 (just above ₹2,000)", run: drop("prd_028", 2149), expected: [{ user: "usr_sim_regular", type: "near_miss" }] },
  { label: "Price rise: Baggy Jeans ₹2,149 → ₹2,599 (no alert expected)", run: drop("prd_028", 2599), expected: [] },
  { label: "Restock: Oversized Hoodie, Grey Marl XS (0 → 6)", run: async () => ({ changeIds: [(await changeStock("prd_011", "Grey Marl", "XS", 6, "script")).changeId] }), expected: [{ user: "usr_sim_size", type: "back_in_stock" }] },
  { label: "Sale starts: Blazers & Coats 25% off", run: () => saleOnSubcategory("Blazers & Coats", 25), expected: [{ user: "usr_sim_bargain", type: "price_drop" }] },
  { label: "Price drop: Satin Midi Skirt ₹1,799 → ₹1,499 while Champagne XS is sold out", run: drop("prd_018", 1499), expected: [{ user: "usr_sim_bargain", type: "substitute" }] },
  { label: "Price drop: Ceramic Vase ₹1,299 → ₹999 while Off White is sold out (no alert expected)", run: drop("prd_053", 999), expected: [] },
  { label: "Restock: Ceramic Vase, Off White (0 → 4)", run: async () => ({ changeIds: [(await changeStock("prd_053", "Off White", "One Size", 4, "script")).changeId] }), expected: [{ user: "usr_sim_size", type: "back_in_stock" }] },
  { label: "New launch: Linen Resort Shirt (Men, ₹1,999)", run: async () => ({ changeIds: [(await launchProduct(await LAUNCHES.linenShirt(), "script")).changeId] }), expected: [{ user: "usr_sim_trend", type: "new_launch" }] },
  { label: "New launch: Sequin Bow Party Dress (Kids, ₹2,199)", run: async () => ({ changeIds: [(await launchProduct(await LAUNCHES.partyDress(), "script")).changeId] }), expected: [{ user: "usr_sim_trend", type: "new_launch" }] },
  { label: "Price drop: Scented Candle in Glass Holder ₹699 → ₹549", run: drop("prd_055", 549), expected: [{ user: "usr_sim_regular", type: "price_drop" }] },
  { label: "Price drop again: Wide High Jeans ₹1,899 → ₹1,699 (watch already fulfilled – no alert expected)", run: drop("prd_016", 1699), expected: [] },
];

export interface StepResult {
  index: number;
  label: string;
  expected: { user: string; type: string }[];
  actual: { user: string; type: string; alertId?: string }[];
  pass: boolean;
  decisions: EngineDecision[];
  ranAt: string;
}

export interface ScenarioState {
  setupAt?: string;
  watchIds: string[];
  setupNotes: { user: string; text: string; summary: string; ok: boolean }[];
  nextStep: number;
  results: StepResult[];
}

export async function getScenarioState(): Promise<ScenarioState> {
  const raw = await getRedis().get(agentKeys.scenarioState);
  return raw ? (JSON.parse(raw) as ScenarioState) : { watchIds: [], setupNotes: [], nextStep: 0, results: [] };
}

async function saveScenarioState(s: ScenarioState) {
  await getRedis().set(agentKeys.scenarioState, JSON.stringify(s));
}

async function ensureSimUser(def: (typeof SIM_SHOPPERS)[number]): Promise<User> {
  const r = getRedis();
  const user: User = {
    id: def.id,
    memberId: `LN-SIM-${def.id.slice(8).toUpperCase()}`,
    name: `${def.name} (${def.persona})`,
    email: `${def.id.replace("usr_sim_", "")}@sim.linea.test`,
    phone: "+91 90000 00000",
    passwordHash: `disabled:${randomBytes(8).toString("hex")}`, // simulated shoppers cannot sign in
    tier: "Member",
    memberPoints: 0,
    preferredDepartment: "",
    savedSizes: { ...def.savedSizes },
    shippingAddress: { street: "-", locality: "-", city: "Mumbai", state: "Maharashtra", pinCode: "400001" },
    createdAt: new Date().toISOString(),
  };
  await r.multi().set(keys.user(user.id), JSON.stringify(user)).sadd(agentKeys.simUsers, user.id).exec();
  return user;
}

/** Resets the catalogue, recreates the simulated shoppers and their watches. */
export async function setupScenario(): Promise<ScenarioState> {
  const r = getRedis();
  await seedDatabase({ fetchExternal: false });
  await r.del(agentKeys.launchedProducts);
  await broadcastInventoryEvent({ type: "SEED_RESET", at: new Date().toISOString() });
  // Skip any change events still queued from earlier runs
  const last = await r.xrevrange(agentKeys.changes, "+", "-", "COUNT", 1);
  if (last.length) await r.set(agentKeys.changesCursor, last[0][0]);

  const users = new Map<string, User>();
  for (const def of SIM_SHOPPERS) {
    await deleteUserAgentData(def.id);
    users.set(def.id, await ensureSimUser(def));
  }
  const state: ScenarioState = { setupAt: new Date().toISOString(), watchIds: [], setupNotes: [], nextStep: 0, results: [] };
  for (const sw of SIM_WATCHES) {
    const reply = await handleShopperMessage({
      user: users.get(sw.user)!,
      text: sw.text,
      context: sw.productId ? { productId: sw.productId } : {},
      channel: "lab",
      forceRules: true,
    });
    if (reply.watch) state.watchIds.push(reply.watch.id);
    state.setupNotes.push({ user: sw.user, text: sw.text, summary: reply.watch?.summary ?? reply.text, ok: Boolean(reply.watch) });
  }
  await saveScenarioState(state);
  return state;
}

export async function runScenarioStep(index?: number): Promise<{ state: ScenarioState; result?: StepResult }> {
  let state = await getScenarioState();
  if (!state.setupAt) state = await setupScenario();
  const i = index ?? state.nextStep;
  const step = SCENARIO[i];
  if (!step) return { state };
  const { changeIds } = await step.run();
  const ids = new Set(changeIds.filter((c): c is string => Boolean(c)));
  // Collect what the engine decided for this step's changes
  const recent = await getRedis().lrange(agentKeys.decisions, 0, 400);
  const decisions = recent.map((d) => JSON.parse(d) as EngineDecision).filter((d) => ids.has(d.changeId) && SIM_SHOPPERS.some((s) => s.id === d.userId));
  const actual = decisions.filter((d) => d.delivered && d.alertType).map((d) => ({ user: d.userId, type: d.alertType as string, alertId: d.alertId }));
  const key = (x: { user: string; type: string }) => `${x.user}:${x.type}`;
  const exp = step.expected.map(key).sort();
  const act = actual.map(key).sort();
  const result: StepResult = {
    index: i,
    label: step.label,
    expected: step.expected,
    actual,
    pass: exp.length === act.length && exp.every((e, k) => e === act[k]),
    decisions,
    ranAt: new Date().toISOString(),
  };
  state.results = [...state.results.filter((r) => r.index !== i), result].sort((a, b) => a.index - b.index);
  state.nextStep = i + 1;
  await saveScenarioState(state);
  return { state, result };
}

export async function runWholeScenario(): Promise<ScenarioState> {
  await setupScenario();
  for (let i = 0; i < SCENARIO.length; i++) await runScenarioStep(i);
  return getScenarioState();
}

export async function getSimInboxes() {
  const alerts = await getAllAlerts(300);
  return SIM_SHOPPERS.map((s) => ({ ...s, alerts: alerts.filter((a) => a.userId === s.id) }));
}

export async function describeSetupWatches(state: ScenarioState) {
  return Promise.all(state.watchIds.map((id) => getWatch(id)));
}
