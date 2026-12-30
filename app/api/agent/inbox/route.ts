import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { getInbox } from "@/lib/agent/alerts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/agent/inbox → { alerts, unread } – the in-app inbox channel. */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ alerts: [], unread: 0 });
  const alerts = await getInbox(user.id, 50);
  const unread = alerts.filter((a) => !a.openedAt && !a.dismissedAt).length;
  return NextResponse.json({ alerts, unread }, { headers: { "Cache-Control": "no-store" } });
}
