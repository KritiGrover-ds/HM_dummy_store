"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Bell, Eye, Pause, Play, Sparkles, Trash2, X } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { useAgent } from "@/context/AgentContext";
import { DEPARTMENT_LABELS, formatINR } from "@/lib/catalogConfig";
import { ProductStrip } from "@/components/agent/ConciergeWidget";
import type { Department } from "@/types/store";
import type { AgentAlert, ShopperInsights, Watch } from "@/types/agent";

type Tab = "alerts" | "watches" | "learned";

const STATUS_STYLE: Record<string, string> = {
  active: "bg-emerald-50 text-emerald-800",
  paused: "bg-amber-50 text-amber-800",
  fulfilled: "bg-black text-white",
  expired: "bg-neutral-100 text-neutral-500",
  cancelled: "bg-neutral-100 text-neutral-500",
};

function fmt(iso: string) {
  return new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
}

export default function WatchlistClient() {
  const { user, loading } = useAuth();
  const { alerts, markAlert, openConcierge, refreshInbox } = useAgent();
  const [tab, setTab] = useState<Tab>("alerts");
  const [watches, setWatches] = useState<Watch[] | null>(null);
  const [insights, setInsights] = useState<ShopperInsights | null>(null);

  const load = useCallback(async () => {
    if (!user) return;
    const [w, i] = await Promise.all([
      fetch("/api/agent/watches", { cache: "no-store" }).then((r) => r.json()).catch(() => ({ watches: [] })),
      fetch("/api/agent/insights", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
    ]);
    setWatches(w.watches ?? []);
    setInsights(i.insights ?? null);
  }, [user]);

  useEffect(() => {
    void load();
    void refreshInbox();
  }, [load, refreshInbox]);

  // Alerts shown on this page count as opened
  useEffect(() => {
    if (tab !== "alerts") return;
    alerts.filter((a) => !a.openedAt && !a.dismissedAt).forEach((a) => void markAlert(a.id, "opened"));
  }, [tab, alerts, markAlert]);

  async function setStatus(w: Watch, status: "active" | "paused" | "cancelled") {
    const res = await fetch(`/api/agent/watches/${w.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status }) });
    if (res.ok) {
      const { watch } = await res.json();
      setWatches((list) => (list ?? []).map((x) => (x.id === w.id ? watch : x)));
    }
  }

  async function toggleEmail(v: boolean) {
    const res = await fetch("/api/agent/insights", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ emailAlerts: v }) });
    if (res.ok) setInsights((await res.json()).insights);
  }

  if (loading) return <div className="mx-auto max-w-[1100px] px-4 py-16 text-sm text-neutral-500">Loading…</div>;
  if (!user) {
    return (
      <div className="mx-auto max-w-[640px] px-4 py-20 text-center">
        <Eye size={32} strokeWidth={1.2} className="mx-auto" />
        <h1 className="mt-4 text-2xl font-semibold">Your Watchlist</h1>
        <p className="mt-2 text-sm text-neutral-600">Sign in to tell our concierge what you're waiting for – a lower price, your size back, or a new launch – and get alerts with the reason.</p>
        <Link href="/login?next=/watchlist" className="mt-6 inline-block bg-black px-6 py-3 text-xs font-semibold uppercase tracking-wider text-white">Sign in</Link>
      </div>
    );
  }

  const visibleAlerts = alerts.filter((a) => !a.dismissedAt);
  const live = (watches ?? []).filter((w) => w.status === "active" || w.status === "paused");
  const ended = (watches ?? []).filter((w) => !(w.status === "active" || w.status === "paused"));

  return (
    <div className="mx-auto max-w-[1100px] px-4 py-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">My Watchlist</h1>
          <p className="mt-1 text-sm text-neutral-600">Everything you've asked the LINEA Concierge to look out for, and every alert it has sent you.</p>
        </div>
        <button onClick={() => openConcierge()} className="flex items-center gap-2 bg-black px-5 py-3 text-xs font-semibold uppercase tracking-wider text-white hover:bg-neutral-800">
          <Sparkles size={15} /> New watch
        </button>
      </div>

      <div className="mt-6 flex gap-6 border-b border-neutral-200 text-sm">
        {([
          ["alerts", `Alerts (${visibleAlerts.length})`],
          ["watches", `Watches (${live.length})`],
          ["learned", "What I've learned"],
        ] as [Tab, string][]).map(([t, label]) => (
          <button key={t} onClick={() => setTab(t)} className={`-mb-px border-b-2 pb-2 ${tab === t ? "border-black font-semibold" : "border-transparent text-neutral-600 hover:text-black"}`}>
            {label}
          </button>
        ))}
      </div>

      {tab === "alerts" && (
        <div className="mt-6 space-y-4">
          {visibleAlerts.length === 0 && <Empty icon={<Bell size={28} strokeWidth={1.2} />} text="No alerts yet. When something you're watching changes, it will appear here with the reason." />}
          {visibleAlerts.map((a) => <AlertCard key={a.id} alert={a} onDismiss={() => markAlert(a.id, "dismissed")} onClick={() => markAlert(a.id, "clicked")} />)}
        </div>
      )}

      {tab === "watches" && (
        <div className="mt-6">
          {watches === null ? (
            <p className="text-sm text-neutral-500">Loading…</p>
          ) : live.length === 0 && ended.length === 0 ? (
            <Empty icon={<Eye size={28} strokeWidth={1.2} />} text="You're not watching anything yet. Open any product and tap “Watch this”, or ask the concierge." />
          ) : (
            <>
              <div className="space-y-3">{live.map((w) => <WatchRow key={w.id} w={w} onStatus={setStatus} />)}</div>
              {ended.length > 0 && (
                <>
                  <h2 className="mb-3 mt-10 text-xs font-semibold uppercase tracking-wider text-neutral-500">Finished</h2>
                  <div className="space-y-3 opacity-80">{ended.map((w) => <WatchRow key={w.id} w={w} onStatus={setStatus} />)}</div>
                </>
              )}
            </>
          )}
        </div>
      )}

      {tab === "learned" && insights && (
        <div className="mt-6 grid gap-6 md:grid-cols-[1fr_1fr]">
          <div className="border border-neutral-200 p-5 text-sm">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-neutral-500">Your shopping profile</h2>
            <p className="mt-1 text-xs text-neutral-500">Learned from your browsing, orders, watches and alerts on LINEA. It stays with LINEA.</p>
            <dl className="mt-4 grid grid-cols-[150px_1fr] gap-y-2.5 text-[13px]">
              <dt className="text-neutral-500">Sizes</dt>
              <dd>{[insights.sizes.top && `Tops ${insights.sizes.top}`, insights.sizes.bottom && `Bottoms ${insights.sizes.bottom}`, insights.sizes.mostChosen && `most often picks ${insights.sizes.mostChosen}`].filter(Boolean).join(" · ") || "Not known yet"}</dd>
              <dt className="text-neutral-500">Typical spend</dt>
              <dd>{insights.budget ? <>{formatINR(insights.budget.typical)} <span className="text-xs text-neutral-500">({insights.budget.basis})</span></> : "Not known yet"}</dd>
              <dt className="text-neutral-500">Favourite departments</dt>
              <dd>{insights.favouriteDepartments.map((d) => DEPARTMENT_LABELS[d as Department] ?? d).join(", ") || "Not known yet"}</dd>
              <dt className="text-neutral-500">Favourite categories</dt>
              <dd>{insights.favouriteCategories.join(", ") || "Not known yet"}</dd>
              <dt className="text-neutral-500">Favourite colours</dt>
              <dd>{insights.favouriteColours.join(", ") || "Not known yet"}</dd>
              <dt className="text-neutral-500">Price sensitivity</dt>
              <dd className="capitalize">{insights.priceSensitivity}</dd>
              <dt className="text-neutral-500">Best time to reach you</dt>
              <dd>{insights.bestHour ? <>around {insights.bestHour.hour}:00 <span className="text-xs text-neutral-500">({insights.bestHour.basis})</span></> : "Not known yet"}</dd>
              <dt className="text-neutral-500">Activity</dt>
              <dd>{insights.activity.productViews} product views · {insights.activity.purchases} orders · {insights.activity.watches} watches · {insights.activity.alertsOpened} alerts opened</dd>
            </dl>
            <label className="mt-5 flex items-center gap-2 border-t border-neutral-200 pt-4 text-[13px]">
              <input type="checkbox" checked={insights.emailAlerts} onChange={(e) => toggleEmail(e.target.checked)} className="h-4 w-4 accent-black" />
              Also send my alerts by email ({user.email})
            </label>
            <p className="mt-1 text-[11px] text-neutral-500">Prototype: emails go to a test inbox you can see in the Agent Lab.</p>
          </div>

          <div className="border border-neutral-200 p-5">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-neutral-500">Suggested for you</h2>
            <p className="mt-1 text-xs text-neutral-500">Watches I could set up, based on your Favourites and what you usually spend.</p>
            {insights.proactive.length === 0 ? (
              <p className="mt-6 text-sm text-neutral-500">Save items to your Favourites and I'll suggest what to watch.</p>
            ) : (
              <ul className="mt-4 space-y-3">
                {insights.proactive.map((s) => (
                  <li key={s.productId} className="flex gap-3">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={s.imageUrl} alt="" className="h-20 w-16 shrink-0 bg-neutral-100 object-cover" />
                    <div className="min-w-0 text-[13px]">
                      <Link href={`/products/${s.slug}`} className="font-semibold hover:underline">{s.title}</Link> <span className="text-neutral-600">{formatINR(s.price)}</span>
                      <p className="text-xs text-neutral-600">{s.why}</p>
                      <button onClick={() => openConcierge({ send: s.request })} className="mt-1 text-xs font-semibold underline">Watch it for me</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Empty({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <div className="border border-dashed border-neutral-300 px-6 py-14 text-center text-sm text-neutral-600">
      <div className="mx-auto mb-3 w-fit text-neutral-400">{icon}</div>
      {text}
    </div>
  );
}

function AlertCard({ alert: a, onDismiss, onClick }: { alert: AgentAlert; onDismiss: () => void; onClick: () => void }) {
  return (
    <div className="border border-neutral-200 p-4">
      <div className="flex gap-4">
        {a.product && (
          <Link href={`/products/${a.product.slug}${a.product.colorName ? `?color=${encodeURIComponent(a.product.colorName)}` : ""}`} onClick={onClick} className="shrink-0">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={a.product.imageUrl} alt={a.product.title} className="h-32 w-24 bg-neutral-100 object-cover" />
          </Link>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-neutral-500">{fmt(a.createdAt)} · {a.channels.includes("email") ? "inbox + email" : "inbox"}</p>
              <p className="mt-0.5 font-semibold">{a.title}</p>
            </div>
            <button onClick={onDismiss} aria-label="Dismiss alert" className="text-neutral-400 hover:text-black"><X size={16} /></button>
          </div>
          {a.product && (
            <p className="mt-1 text-sm">
              <span className={a.product.originalPrice ? "font-semibold text-[#E50010]" : "font-semibold"}>{formatINR(a.product.price)}</span>
              {a.product.originalPrice && <span className="ml-2 text-neutral-400 line-through">{formatINR(a.product.originalPrice)}</span>}
            </p>
          )}
          <p className="mt-2 text-[13px] text-neutral-800">{a.message}</p>
          <p className="mt-2 bg-[#faf9f8] px-3 py-2 text-xs text-neutral-700"><span className="font-semibold">Why you got this:</span> {a.reason}</p>
          {a.product && (
            <Link href={`/products/${a.product.slug}${a.product.colorName ? `?color=${encodeURIComponent(a.product.colorName)}` : ""}`} onClick={onClick} className="mt-3 inline-block bg-black px-4 py-2 text-[11px] font-semibold uppercase tracking-wider text-white">
              View item
            </Link>
          )}
        </div>
      </div>
      {a.suggestions.length > 0 && (
        <div className="mt-4 border-t border-neutral-100 pt-3">
          <p className="mb-2 text-xs font-semibold">Similar styles available now</p>
          <ProductStrip products={a.suggestions} onClick={onClick} />
        </div>
      )}
    </div>
  );
}

function WatchRow({ w, onStatus }: { w: Watch; onStatus: (w: Watch, s: "active" | "paused" | "cancelled") => void }) {
  return (
    <div className="flex gap-4 border border-neutral-200 p-4">
      {w.productImageUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={w.productImageUrl} alt="" className="h-24 w-[72px] shrink-0 bg-neutral-100 object-cover" />
      ) : (
        <div className="flex h-24 w-[72px] shrink-0 items-center justify-center bg-[#f4f1ec] text-[10px] font-semibold uppercase tracking-wider text-neutral-600">New<br />launch</div>
      )}
      <div className="min-w-0 flex-1 text-[13px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${STATUS_STYLE[w.status]}`}>{w.status}</span>
          {w.productSlug ? <Link href={`/products/${w.productSlug}`} className="font-semibold hover:underline">{w.productTitle}</Link> : <span className="font-semibold">New launches</span>}
        </div>
        <p className="mt-1.5">{w.summary}</p>
        <p className="mt-1 text-xs text-neutral-500">
          You said: “{w.requestText}” · understood by {w.understoodBy === "ai" ? "AI" : w.understoodBy === "form" ? "form" : "rules"} · {w.alertCount} alert{w.alertCount === 1 ? "" : "s"} sent
        </p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-2 text-xs">
        {w.status === "active" && <button onClick={() => onStatus(w, "paused")} className="flex items-center gap-1 underline"><Pause size={12} /> Pause</button>}
        {(w.status === "paused" || w.status === "expired" || w.status === "fulfilled") && w.kind === "product" && (
          <button onClick={() => onStatus(w, "active")} className="flex items-center gap-1 underline"><Play size={12} /> {w.status === "paused" ? "Resume" : "Watch again"}</button>
        )}
        {w.status !== "cancelled" && <button onClick={() => onStatus(w, "cancelled")} className="flex items-center gap-1 text-neutral-500 underline"><Trash2 size={12} /> Remove</button>}
      </div>
    </div>
  );
}
