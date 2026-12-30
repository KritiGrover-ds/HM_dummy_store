import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { setWatchStatus } from "@/lib/agent/store";
import { recordResponse } from "@/lib/agent/responses";
import type { WatchStatus } from "@/types/agent";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** PATCH /api/agent/watches/{id} { status: "active" | "paused" | "cancelled" } */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  const { id } = await params;
  const b = await request.json().catch(() => ({}));
  const allowed: WatchStatus[] = ["active", "paused", "cancelled"];
  if (!allowed.includes(b.status)) return NextResponse.json({ error: "status must be active, paused or cancelled" }, { status: 400 });
  const watch = await setWatchStatus(user.id, id, b.status);
  if (!watch) return NextResponse.json({ error: "Watch not found" }, { status: 404 });
  if (b.status === "cancelled") await recordResponse("watch_cancelled", { userId: user.id, watchId: id, productId: watch.productId });
  return NextResponse.json({ watch });
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  const { id } = await ctx.params;
  const watch = await setWatchStatus(user.id, id, "cancelled");
  if (!watch) return NextResponse.json({ error: "Watch not found" }, { status: 404 });
  await recordResponse("watch_cancelled", { userId: user.id, watchId: id, productId: watch.productId });
  return NextResponse.json({ watch });
}
