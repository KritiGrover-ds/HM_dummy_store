import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { handleShopperMessage } from "@/lib/agent/capture";
import type { ConciergeContext } from "@/types/agent";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** POST /api/agent/chat { message, context? } → AgentReply (website concierge channel). */
export async function POST(request: NextRequest) {
  let body: { message?: string; context?: ConciergeContext };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  try {
    const user = await getCurrentUser();
    const ctx = body.context ?? {};
    const reply = await handleShopperMessage({
      user,
      text: String(body.message ?? ""),
      context: {
        productId: typeof ctx.productId === "string" ? ctx.productId.slice(0, 40) : undefined,
        colorName: typeof ctx.colorName === "string" ? ctx.colorName.slice(0, 60) : undefined,
        size: typeof ctx.size === "string" ? ctx.size.slice(0, 20) : undefined,
      },
      channel: "web",
    });
    return NextResponse.json(reply);
  } catch (err) {
    console.error("[agent:chat]", err);
    return NextResponse.json({ text: "Sorry, I couldn't process that just now. Please try again in a moment." }, { status: 503 });
  }
}
