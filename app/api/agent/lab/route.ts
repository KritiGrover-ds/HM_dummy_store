import { NextRequest, NextResponse } from "next/server";
import { getRedis } from "@/lib/redis";
import { getAllProducts } from "@/lib/db";
import { aiEnabled, aiModelName } from "@/lib/agent/llm";
import { agentKeys } from "@/lib/agent/keys";
import { getAllAlerts, getEmailOutbox } from "@/lib/agent/alerts";
import { changePrice, changeStock, getRecentChanges, getRecentDecisions, processPendingChanges } from "@/lib/agent/changes";
import { getFunnel } from "@/lib/agent/responses";
import { getAllWatches } from "@/lib/agent/store";
import { LAUNCHES, SCENARIO, SIM_SHOPPERS, getScenarioState, runScenarioStep, runWholeScenario, setupScenario } from "@/lib/agent/planned";
import { launchProduct } from "@/lib/agent/changes";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

// Agent Lab – the test bench for planned catalogue changes.
// If AGENT_LAB_KEY is set, every call needs header `x-lab-key` (or ?key=).
// On the live Vercel site the lab stays locked until AGENT_LAB_KEY is set,
// because its test runs reset the catalogue.

function authorised(request: NextRequest): boolean {
  const key = process.env.AGENT_LAB_KEY;
  if (!key) return process.env.VERCEL_ENV !== "production";
  return request.headers.get("x-lab-key") === key || request.nextUrl.searchParams.get("key") === key;
}

export async function GET(request: NextRequest) {
  if (!authorised(request)) return NextResponse.json({ error: "Lab key required" }, { status: 401 });
  const [changes, decisions, alerts, emails, funnel, watches, scenario, products] = await Promise.all([
    getRecentChanges(60),
    getRecentDecisions(150),
    getAllAlerts(150),
    getEmailOutbox(40),
    getFunnel(),
    getAllWatches(),
    getScenarioState(),
    getAllProducts(),
  ]);
  const simIds = new Set<string>(SIM_SHOPPERS.map((s) => s.id));
  return NextResponse.json(
    {
      ai: { enabled: aiEnabled(), model: aiModelName() },
      scenario: { ...scenario, steps: SCENARIO.map((s, i) => ({ index: i, label: s.label, expected: s.expected })) },
      shoppers: SIM_SHOPPERS,
      changes,
      decisions,
      alerts,
      emails,
      funnel,
      watches: watches.map((w) => ({ ...w, simulated: simIds.has(w.userId) })),
      products: products
        .map((p) => ({ id: p.id, title: p.title, price: p.price, originalPrice: p.originalPrice, variants: p.variants.map((v) => ({ colorName: v.colorName, sizes: v.sizes })) }))
        .sort((a, b) => a.title.localeCompare(b.title)),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(request: NextRequest) {
  if (!authorised(request)) return NextResponse.json({ error: "Lab key required" }, { status: 401 });
  const b = await request.json().catch(() => ({}));
  try {
    switch (b.action) {
      case "setup":
        return NextResponse.json({ state: await setupScenario() });
      case "step":
        return NextResponse.json(await runScenarioStep(typeof b.index === "number" ? b.index : undefined));
      case "run_all":
        return NextResponse.json({ state: await runWholeScenario() });
      case "price":
        return NextResponse.json(await changePrice(String(b.productId), Number(b.price), "lab"));
      case "stock":
        return NextResponse.json(await changeStock(String(b.productId), String(b.colorName), String(b.size), Number(b.stock), "lab"));
      case "launch": {
        const make = LAUNCHES[b.launch as keyof typeof LAUNCHES];
        if (!make) return NextResponse.json({ error: "Unknown launch" }, { status: 400 });
        return NextResponse.json(await launchProduct(await make(), "lab"));
      }
      case "process":
        return NextResponse.json({ decisions: await processPendingChanges() });
      case "clear_logs": {
        const r = getRedis();
        await r.del(agentKeys.decisions, agentKeys.emailOutbox, agentKeys.funnel);
        return NextResponse.json({ ok: true });
      }
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (err) {
    console.error("[agent:lab]", err);
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
