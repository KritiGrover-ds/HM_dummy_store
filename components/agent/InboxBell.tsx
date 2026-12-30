"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Bell } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { useAgent } from "@/context/AgentContext";
import { formatINR } from "@/lib/catalogConfig";

function ago(iso: string) {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** Header bell: the in-app inbox channel. */
export default function InboxBell() {
  const { user } = useAuth();
  const { alerts, unread, markAlert } = useAgent();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  if (!user) return null;
  const visible = alerts.filter((a) => !a.dismissedAt).slice(0, 6);

  return (
    <div ref={ref} className="relative">
      <button onClick={() => setOpen((v) => !v)} className="relative flex items-center gap-1.5 hover:underline" aria-label="Alerts">
        <Bell size={20} strokeWidth={1.5} />
        <span className="hidden md:inline">Alerts</span>
        {unread > 0 && (
          <span className="absolute -right-2 -top-1.5 min-w-[16px] rounded-full bg-[#E50010] px-1 text-center text-[10px] font-semibold leading-4 text-white">{unread}</span>
        )}
      </button>
      {open && (
        <div className="absolute right-0 top-full z-50 mt-3 w-[340px] border border-neutral-200 bg-white text-left shadow-lg">
          <div className="flex items-center justify-between border-b border-neutral-200 px-4 py-2.5">
            <p className="text-xs font-semibold uppercase tracking-wider">Your alerts</p>
            <Link href="/watchlist" onClick={() => setOpen(false)} className="text-xs underline">Watchlist</Link>
          </div>
          {visible.length === 0 ? (
            <p className="px-4 py-6 text-center text-xs text-neutral-500">No alerts yet. Ask the concierge to watch something for you.</p>
          ) : (
            <ul className="max-h-[420px] divide-y divide-neutral-100 overflow-y-auto">
              {visible.map((a) => (
                <li key={a.id} className={`px-4 py-3 ${a.openedAt ? "" : "bg-[#fdf7f6]"}`}>
                  <Link
                    href={a.product ? `/products/${a.product.slug}${a.product.colorName ? `?color=${encodeURIComponent(a.product.colorName)}` : ""}` : "/watchlist"}
                    onClick={() => {
                      void markAlert(a.id, "clicked");
                      setOpen(false);
                    }}
                    className="flex gap-3"
                  >
                    {a.product && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={a.product.imageUrl} alt="" className="h-16 w-12 shrink-0 bg-neutral-100 object-cover" />
                    )}
                    <div className="min-w-0 text-xs">
                      <p className="font-semibold">{a.title}</p>
                      {a.product && <p className="text-[#E50010]">{formatINR(a.product.price)}</p>}
                      <p className="mt-0.5 line-clamp-2 text-neutral-600">{a.reason}</p>
                      <p className="mt-0.5 text-[10px] text-neutral-400">{ago(a.createdAt)}{a.suggestions.length ? ` · ${a.suggestions.length} similar item${a.suggestions.length > 1 ? "s" : ""}` : ""}</p>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <Link href="/watchlist" onClick={() => setOpen(false)} className="block border-t border-neutral-200 py-2.5 text-center text-xs font-semibold uppercase tracking-wider hover:bg-neutral-50">
            See all alerts
          </Link>
        </div>
      )}
    </div>
  );
}
