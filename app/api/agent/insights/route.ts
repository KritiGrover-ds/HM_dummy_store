import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { getShopperInsights } from "@/lib/agent/insights";
import { setPrefs } from "@/lib/agent/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/agent/insights → what the agent has learned about the signed-in shopper. */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  return NextResponse.json({ insights: await getShopperInsights(user.id) }, { headers: { "Cache-Control": "no-store" } });
}

/** PATCH /api/agent/insights { emailAlerts: boolean } */
export async function PATCH(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  const b = await request.json().catch(() => ({}));
  if (typeof b.emailAlerts === "boolean") await setPrefs(user.id, { emailAlerts: b.emailAlerts });
  return NextResponse.json({ insights: await getShopperInsights(user.id) });
}
