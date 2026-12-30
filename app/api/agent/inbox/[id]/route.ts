import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { markAlert } from "@/lib/agent/alerts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** POST /api/agent/inbox/{id} { action: "opened" | "clicked" | "dismissed" } – response tracking. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  const { id } = await params;
  const b = await request.json().catch(() => ({}));
  if (!["opened", "clicked", "dismissed"].includes(b.action)) return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  const alert = await markAlert(user.id, id, b.action);
  if (!alert) return NextResponse.json({ error: "Alert not found" }, { status: 404 });
  return NextResponse.json({ alert });
}
