import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { getUserWatches } from "@/lib/agent/store";
import { createWatchFromForm } from "@/lib/agent/capture";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/agent/watches → the shopper's watches. */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  return NextResponse.json({ watches: await getUserWatches(user.id) }, { headers: { "Cache-Control": "no-store" } });
}

/**
 * POST /api/agent/watches { productId, size?, colorName?, maxPrice?, minDiscountPercent?, anyPriceDrop?, backInStock?, days? }
 * Structured form – the fallback when the AI model is unavailable.
 */
export async function POST(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  const b = await request.json().catch(() => ({}));
  if (typeof b.productId !== "string") return NextResponse.json({ error: "productId is required" }, { status: 400 });
  const num = (v: unknown) => (typeof v === "number" && v > 0 ? v : undefined);
  const reply = await createWatchFromForm(user, {
    productId: b.productId,
    size: typeof b.size === "string" ? b.size : undefined,
    colorName: typeof b.colorName === "string" ? b.colorName : undefined,
    maxPrice: num(b.maxPrice),
    minDiscountPercent: num(b.minDiscountPercent),
    anyPriceDrop: Boolean(b.anyPriceDrop),
    backInStock: Boolean(b.backInStock),
    days: num(b.days),
  });
  return NextResponse.json(reply, { status: reply.watch ? 201 : 200 });
}
