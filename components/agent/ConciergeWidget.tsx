"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Bell, Eye, Loader2, Send, Sparkles, X } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { useAgent } from "@/context/AgentContext";
import { formatINR } from "@/lib/catalogConfig";
import type { AgentReply, ProductMini, Watch } from "@/types/agent";

interface Msg {
  id: number;
  role: "shopper" | "agent";
  text: string;
  reply?: AgentReply;
}

let msgId = 0;

export default function ConciergeWidget() {
  const { user } = useAuth();
  const { open, setOpen, pageProduct, setPageProduct, prefill, pendingSend, consumeSend, newAlertToast, clearToast, refreshInbox } = useAgent();
  const pathname = usePathname();
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [cancelled, setCancelled] = useState<Set<string>>(new Set());
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      if (prefill) setInput(prefill);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [open, prefill]);

  useEffect(() => {
    if (open && pendingSend) {
      const s = consumeSend();
      if (s) void send(s);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pendingSend]);

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, busy]);

  useEffect(() => {
    if (!newAlertToast) return;
    const t = setTimeout(clearToast, 9000);
    return () => clearTimeout(t);
  }, [newAlertToast, clearToast]);

  async function send(text: string) {
    const message = text.trim();
    if (!message || busy) return;
    setMessages((m) => [...m, { id: ++msgId, role: "shopper", text: message }]);
    setInput("");
    setBusy(true);
    try {
      const res = await fetch("/api/agent/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message,
          context: pageProduct ? { productId: pageProduct.productId, colorName: pageProduct.colorName, size: pageProduct.size } : {},
        }),
      });
      const reply = (await res.json()) as AgentReply;
      setMessages((m) => [...m, { id: ++msgId, role: "agent", text: reply.text, reply }]);
      if (reply.watch) void refreshInbox();
    } catch {
      setMessages((m) => [...m, { id: ++msgId, role: "agent", text: "Sorry, I couldn't reach the store just now. Please try again." }]);
    } finally {
      setBusy(false);
    }
  }

  async function undoWatch(w: Watch) {
    await fetch(`/api/agent/watches/${w.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "cancelled" }) });
    setCancelled((s) => new Set(s).add(w.id));
  }

  const onProductPage = pathname.startsWith("/products/") && pageProduct?.productId;
  const chips: string[] = onProductPage
    ? [
        "Tell me about any price drop",
        ...(pageProduct?.soldOutSizes?.length ? [`Tell me when size ${pageProduct.soldOutSizes[0]} is back`] : ["Tell me when my size is back in stock"]),
        "Show me something similar",
      ]
    : ["What can you do?", "Show my watches", "Tell me when new linen shirts launch"];

  return (
    <>
      {/* Live alert toast */}
      {newAlertToast && (
        <div className="fixed right-4 top-32 z-[60] w-[320px] border border-black bg-white p-3 shadow-lg">
          <div className="flex items-start gap-2">
            <Bell size={16} className="mt-0.5 shrink-0 text-[#E50010]" />
            <div className="min-w-0 flex-1 text-[13px]">
              <p className="font-semibold">{newAlertToast.title}</p>
              <p className="mt-0.5 line-clamp-2 text-neutral-600">{newAlertToast.message}</p>
              <Link href="/watchlist" onClick={clearToast} className="mt-1 inline-block text-xs font-semibold underline">View in your inbox</Link>
            </div>
            <button onClick={clearToast} aria-label="Close"><X size={14} /></button>
          </div>
        </div>
      )}

      {/* Launcher */}
      {!open && (
        <button
          onClick={() => setOpen(true)}
          className="fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-full bg-black px-5 py-3.5 text-xs font-semibold uppercase tracking-wider text-white shadow-lg hover:bg-neutral-800"
        >
          <Sparkles size={16} /> Ask LINEA Concierge
        </button>
      )}

      {/* Panel */}
      {open && (
        <div className="fixed bottom-0 right-0 z-50 flex h-[100dvh] w-full flex-col border-l border-neutral-200 bg-white shadow-2xl sm:bottom-5 sm:right-5 sm:h-[640px] sm:max-h-[calc(100dvh-40px)] sm:w-[400px] sm:border">
          <div className="flex items-center justify-between border-b border-neutral-200 px-4 py-3">
            <div>
              <p className="flex items-center gap-1.5 text-sm font-semibold"><Sparkles size={15} /> LINEA Concierge</p>
              <p className="text-[11px] text-neutral-500">Tell me what you're waiting for – I'll keep watching</p>
            </div>
            <button onClick={() => setOpen(false)} aria-label="Close concierge"><X size={20} strokeWidth={1.5} /></button>
          </div>

          {pageProduct?.productId && onProductPage && (
            <div className="flex items-center justify-between gap-2 bg-[#faf9f8] px-4 py-2 text-[11px] text-neutral-700">
              <span className="flex min-w-0 items-center gap-1.5">
                <Eye size={13} className="shrink-0" />
                <span className="truncate">
                  Looking at: <span className="font-semibold">{pageProduct.title}</span>
                  {pageProduct.colorName ? ` · ${pageProduct.colorName}` : ""}
                  {pageProduct.size ? ` · size ${pageProduct.size}` : ""}
                </span>
              </span>
              <button onClick={() => setPageProduct(null)} className="shrink-0 underline">Not this item</button>
            </div>
          )}

          <div ref={bodyRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-4 text-[13px]">
            {messages.length === 0 && (
              <div className="bg-[#f4f1ec] p-3 leading-relaxed">
                <p className="font-semibold">Hi{user ? ` ${user.name.split(" ")[0]}` : ""}! I'm your LINEA shopping concierge.</p>
                <p className="mt-1 text-neutral-700">
                  Tell me in your own words what you're waiting for – a lower price, your size back in stock, or a new launch – and I'll alert you, with the reason, when it happens.
                </p>
                <p className="mt-2 text-neutral-600">Try: “Tell me when these are under ₹2,000 in size 30”.</p>
                {!user && (
                  <Link href={`/login?next=${encodeURIComponent(pathname)}`} className="mt-3 inline-block bg-black px-4 py-2 text-[11px] font-semibold uppercase tracking-wider text-white">Sign in to start</Link>
                )}
              </div>
            )}

            {messages.map((m) =>
              m.role === "shopper" ? (
                <div key={m.id} className="ml-auto max-w-[85%] bg-black px-3 py-2 text-white">{m.text}</div>
              ) : (
                <div key={m.id} className="max-w-[92%] space-y-2">
                  <div className="whitespace-pre-line bg-[#faf9f8] px-3 py-2 leading-relaxed">{m.text}</div>
                  {m.reply?.watch && <WatchCard watch={m.reply.watch} cancelled={cancelled.has(m.reply.watch.id)} onUndo={() => undoWatch(m.reply!.watch!)} />}
                  {m.reply?.products && m.reply.products.length > 0 && <ProductStrip products={m.reply.products} />}
                  {m.reply?.watches && m.reply.watches.length > 0 && (
                    <div className="space-y-1.5">
                      {m.reply.watches.slice(0, 5).map((w) => (
                        <div key={w.id} className="border border-neutral-200 px-3 py-2 text-xs">
                          <span className={`mr-1.5 inline-block px-1.5 text-[10px] font-semibold uppercase ${w.status === "active" ? "bg-emerald-50 text-emerald-800" : "bg-neutral-100 text-neutral-600"}`}>{w.status}</span>
                          {w.summary.split(". I'm watching")[0]}.
                        </div>
                      ))}
                      <Link href="/watchlist" className="inline-block text-xs font-semibold underline">Manage on your Watchlist</Link>
                    </div>
                  )}
                  {m.reply?.question && (
                    <div className="flex flex-wrap gap-1.5">
                      {m.reply.question.options.map((o) => (
                        <button key={o} onClick={() => send(o)} className="border border-black px-2.5 py-1 text-xs hover:bg-black hover:text-white">{o}</button>
                      ))}
                    </div>
                  )}
                  {m.reply?.needsLogin && (
                    <Link href={`/login?next=${encodeURIComponent(pathname)}`} className="inline-block bg-black px-4 py-2 text-[11px] font-semibold uppercase tracking-wider text-white">Sign in</Link>
                  )}
                </div>
              )
            )}
            {busy && (
              <div className="flex items-center gap-2 text-xs text-neutral-500"><Loader2 size={14} className="animate-spin" /> Checking the store…</div>
            )}
          </div>

          <div className="border-t border-neutral-200 px-3 pb-3 pt-2">
            <div className="mb-2 flex gap-1.5 overflow-x-auto pb-1">
              {chips.map((c) => (
                <button key={c} onClick={() => send(c)} disabled={busy} className="shrink-0 rounded-full border border-neutral-300 px-3 py-1 text-[11px] hover:border-black disabled:opacity-50">{c}</button>
              ))}
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void send(input);
              }}
              className="flex items-center gap-2 border border-black px-3"
            >
              <input
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder={onProductPage ? "e.g. under ₹2,000 in size 30" : "What are you waiting for?"}
                maxLength={600}
                className="h-11 min-w-0 flex-1 bg-transparent text-[13px] outline-none"
              />
              <button type="submit" disabled={busy || !input.trim()} aria-label="Send" className="disabled:opacity-30"><Send size={18} strokeWidth={1.5} /></button>
            </form>
            <p className="mt-1.5 text-[10px] leading-snug text-neutral-500">AI reads your request; whether to alert you is decided by fixed rules, so every alert comes with its reason.</p>
          </div>
        </div>
      )}
    </>
  );
}

function WatchCard({ watch, cancelled, onUndo }: { watch: Watch; cancelled: boolean; onUndo: () => void }) {
  const c = watch.conditions;
  const rows: [string, string][] = [];
  if (watch.kind === "product") {
    rows.push(["Item", [watch.productTitle, watch.colorName].filter(Boolean).join(" · ")]);
    rows.push(["Size", watch.size ? `${watch.size}${watch.filledFromProfile.includes("size") ? " (your saved size)" : ""}` : "Any"]);
  } else {
    rows.push(["New launches", [watch.launch?.department, ...(watch.launch?.keywords ?? [])].filter(Boolean).join(" · ") || "Any"]);
    if (watch.size) rows.push(["Size", watch.size]);
  }
  if (typeof c.maxPrice === "number") rows.push(["Price", `${formatINR(c.maxPrice)} or less`]);
  else if (c.minDiscountPercent) rows.push(["Price", `${c.minDiscountPercent}% off or more`]);
  else if (c.anyPriceDrop) rows.push(["Price", `Any drop below ${formatINR(watch.priceAtCreation ?? 0)}`]);
  if (c.needsStock) rows.push(["Stock", "Must be in stock"]);
  rows.push(["Until", new Date(watch.expiresAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })]);
  return (
    <div className={`border ${cancelled ? "border-neutral-200 opacity-60" : "border-black"} p-3`}>
      <p className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider">
        <Eye size={13} /> {cancelled ? "Watch removed" : "Watch saved"}
      </p>
      <dl className="grid grid-cols-[84px_1fr] gap-y-1 text-xs">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-neutral-500">{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {!cancelled && (
        <div className="mt-2 flex gap-3 text-xs">
          <Link href="/watchlist" className="font-semibold underline">See all watches</Link>
          <button onClick={onUndo} className="text-neutral-600 underline">Undo</button>
        </div>
      )}
    </div>
  );
}

export function ProductStrip({ products, onClick }: { products: ProductMini[]; onClick?: (p: ProductMini) => void }) {
  return (
    <div className="flex gap-2 overflow-x-auto pb-1">
      {products.map((p) => (
        <Link
          key={p.productId}
          href={`/products/${p.slug}${p.colorName ? `?color=${encodeURIComponent(p.colorName)}` : ""}`}
          onClick={() => onClick?.(p)}
          className="w-[132px] shrink-0 border border-neutral-200 hover:border-black"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={p.imageUrl} alt={p.title} className="aspect-[3/4] w-full bg-neutral-100 object-cover" loading="lazy" />
          <div className="p-2 text-[11px] leading-snug">
            <p className="line-clamp-2 font-semibold">{p.title}</p>
            <p className={p.originalPrice ? "text-[#E50010]" : ""}>
              {formatINR(p.price)} {p.originalPrice && <span className="text-neutral-400 line-through">{formatINR(p.originalPrice)}</span>}
            </p>
            {p.why && <p className="mt-0.5 line-clamp-3 text-neutral-500">{p.why}</p>}
          </div>
        </Link>
      ))}
    </div>
  );
}
