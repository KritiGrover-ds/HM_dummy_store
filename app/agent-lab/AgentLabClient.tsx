"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, CircleDashed, FlaskConical, Loader2, Play, RefreshCw, XCircle } from "lucide-react";
import { formatINR } from "@/lib/catalogConfig";
import type { AgentAlert, CatalogueChange, EmailMessage, EngineDecision, Watch } from "@/types/agent";

interface StepInfo { index: number; label: string; expected: { user: string; type: string }[] }
interface StepResult { index: number; pass: boolean; actual: { user: string; type: string }[]; decisions: EngineDecision[]; ranAt: string }
interface LabState {
  ai: { enabled: boolean; model: string };
  scenario: { setupAt?: string; nextStep: number; results: StepResult[]; setupNotes: { user: string; text: string; summary: string; ok: boolean }[]; steps: StepInfo[] };
  shoppers: { id: string; name: string; persona: string }[];
  changes: CatalogueChange[];
  decisions: EngineDecision[];
  alerts: AgentAlert[];
  emails: EmailMessage[];
  funnel: Record<string, number>;
  watches: (Watch & { simulated: boolean })[];
  products: { id: string; title: string; price: number; originalPrice?: number; variants: { colorName: string; sizes: { size: string; stock: number }[] }[] }[];
}

const OUTCOME_STYLE: Record<string, string> = {
  match: "bg-emerald-50 text-emerald-800",
  near_miss: "bg-amber-50 text-amber-800",
  unavailable: "bg-sky-50 text-sky-800",
  no_match: "bg-neutral-100 text-neutral-600",
  skipped: "bg-neutral-100 text-neutral-400",
};

function t(iso: string) {
  return new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Asia/Kolkata" });
}

export default function AgentLabClient() {
  const [state, setState] = useState<LabState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [auto, setAuto] = useState(true);
  const [labKey, setLabKey] = useState("");
  const [needKey, setNeedKey] = useState(false);
  // manual change form
  const [pid, setPid] = useState("");
  const [price, setPrice] = useState("");
  const [color, setColor] = useState("");
  const [size, setSize] = useState("");
  const [stock, setStock] = useState("5");

  const headers = useMemo(() => ({ "Content-Type": "application/json", ...(labKey ? { "x-lab-key": labKey } : {}) }), [labKey]);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/agent/lab", { cache: "no-store", headers });
      if (res.status === 401) {
        setNeedKey(true);
        return;
      }
      setNeedKey(false);
      setState(await res.json());
    } catch {
      setError("Could not reach the server");
    }
  }, [headers]);

  useEffect(() => {
    try {
      setLabKey(window.localStorage.getItem("linea_lab_key") ?? "");
    } catch {
      /* ignore */
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!auto) return;
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [auto, load]);

  async function act(name: string, body: Record<string, unknown>) {
    setBusy(name);
    setError(null);
    try {
      const res = await fetch("/api/agent/lab", { method: "POST", headers, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) setError(data.error ?? "Failed");
      await load();
    } catch {
      setError("Request failed");
    } finally {
      setBusy(null);
    }
  }

  const product = state?.products.find((p) => p.id === pid);
  const variant = product?.variants.find((v) => v.colorName === color) ?? product?.variants[0];
  const userName = (id: string) => state?.shoppers.find((s) => s.id === id)?.name ?? (id === "usr_demo_member" ? "Aanya (demo member)" : id);
  const results = new Map((state?.scenario.results ?? []).map((r) => [r.index, r]));
  const passed = state?.scenario.results.filter((r) => r.pass).length ?? 0;

  if (needKey) {
    return (
      <div className="mx-auto max-w-md px-4 py-20 text-sm">
        <h1 className="text-xl font-semibold">Agent Lab</h1>
        <p className="mt-2 text-neutral-600">This lab is protected. Enter the lab key (AGENT_LAB_KEY).</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            try {
              window.localStorage.setItem("linea_lab_key", labKey);
            } catch {
              /* ignore */
            }
            void load();
          }}
          className="mt-4 flex gap-2"
        >
          <input value={labKey} onChange={(e) => setLabKey(e.target.value)} type="password" className="flex-1 border border-black px-3 py-2" />
          <button className="bg-black px-4 text-xs font-semibold uppercase text-white">Open</button>
        </form>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[1440px] px-4 py-8 text-[13px]">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold"><FlaskConical size={22} /> Agent Lab</h1>
          <p className="mt-1 max-w-3xl text-neutral-600">
            Test bench for the LINEA Shopping Agent. Apply planned price, stock and launch changes to the Redis catalogue and watch each step of the pipeline:
            change event → trigger engine decision (rules) → alert orchestration → inbox and email → shopper response.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className={`px-2 py-1 font-semibold ${state?.ai.enabled ? "bg-emerald-50 text-emerald-800" : "bg-amber-50 text-amber-800"}`}>
            Request understanding: {state?.ai.enabled ? `AI (${state.ai.model})` : "rules fallback – set ANTHROPIC_API_KEY to use AI"}
          </span>
          <label className="flex items-center gap-1.5"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} className="accent-black" /> Auto-refresh</label>
          <button onClick={load} className="flex items-center gap-1 underline"><RefreshCw size={12} /> Refresh</button>
        </div>
      </div>
      {error && <p className="mt-3 bg-red-50 px-3 py-2 text-[#E50010]">{error}</p>}

      {/* Planned scenario */}
      <section className="mt-8 border border-black p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold uppercase tracking-wider">Planned changes – expected vs actual alerts</h2>
            <p className="mt-1 text-neutral-600">
              Four simulated shoppers set up watches in plain language. Each planned change has a known right answer, so we can check the agent sends exactly those alerts.
              {state?.scenario.setupAt && <> Set up at {t(state.scenario.setupAt)} · <span className="font-semibold">{passed}/{state.scenario.results.length} steps passed</span></>}
            </p>
          </div>
          <div className="flex gap-2">
            <button onClick={() => act("setup", { action: "setup" })} disabled={Boolean(busy)} className="border border-black px-4 py-2 text-xs font-semibold uppercase tracking-wider hover:bg-neutral-50 disabled:opacity-50">
              {busy === "setup" ? <Loader2 size={14} className="animate-spin" /> : "1. Reset & set up shoppers"}
            </button>
            <button onClick={() => act("step", { action: "step" })} disabled={Boolean(busy) || !state?.scenario.setupAt || (state?.scenario.nextStep ?? 0) >= (state?.scenario.steps.length ?? 0)} className="border border-black px-4 py-2 text-xs font-semibold uppercase tracking-wider hover:bg-neutral-50 disabled:opacity-50">
              {busy === "step" ? <Loader2 size={14} className="animate-spin" /> : "2. Run next change"}
            </button>
            <button onClick={() => act("run_all", { action: "run_all" })} disabled={Boolean(busy)} className="flex items-center gap-1.5 bg-black px-4 py-2 text-xs font-semibold uppercase tracking-wider text-white disabled:opacity-50">
              {busy === "run_all" ? <Loader2 size={14} className="animate-spin" /> : <Play size={13} />} Run whole test
            </button>
          </div>
        </div>

        {state?.scenario.setupNotes.length ? (
          <details className="mt-4">
            <summary className="cursor-pointer text-xs font-semibold">Watches the simulated shoppers set up ({state.scenario.setupNotes.length})</summary>
            <ul className="mt-2 grid gap-2 md:grid-cols-2">
              {state.scenario.setupNotes.map((n, i) => (
                <li key={i} className="bg-[#faf9f8] px-3 py-2 text-xs">
                  <p className="font-semibold">{userName(n.user)}</p>
                  <p className="text-neutral-600">“{n.text}”</p>
                  <p className="mt-0.5">→ {n.summary}</p>
                </li>
              ))}
            </ul>
          </details>
        ) : null}

        <table className="mt-4 w-full text-left text-xs">
          <thead className="border-b border-neutral-200 text-neutral-500">
            <tr><th className="w-8 py-2">#</th><th>Planned change</th><th>Expected alerts</th><th>Actual alerts</th><th className="w-20">Result</th></tr>
          </thead>
          <tbody>
            {state?.scenario.steps.map((s) => {
              const r = results.get(s.index);
              return (
                <tr key={s.index} className={`border-b border-neutral-100 align-top ${state.scenario.nextStep === s.index ? "bg-[#fdf7f6]" : ""}`}>
                  <td className="py-2">{s.index + 1}</td>
                  <td className="py-2 pr-3">{s.label}</td>
                  <td className="py-2 pr-3">{s.expected.length ? s.expected.map((e) => `${userName(e.user).split(" (")[0]}: ${e.type}`).join(", ") : <span className="text-neutral-400">none</span>}</td>
                  <td className="py-2 pr-3">
                    {r ? (r.actual.length ? r.actual.map((a) => `${userName(a.user).split(" (")[0]}: ${a.type}`).join(", ") : <span className="text-neutral-400">none</span>) : ""}
                    {r && r.decisions.length > 0 && (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-neutral-500">{r.decisions.length} decision{r.decisions.length > 1 ? "s" : ""}</summary>
                        <ul className="mt-1 space-y-1">
                          {r.decisions.map((d, i) => (
                            <li key={i}><span className={`mr-1 px-1 ${OUTCOME_STYLE[d.outcome]}`}>{d.outcome}</span>{userName(d.userId).split(" (")[0]}: {d.reason}{d.suppressedBecause ? ` (held: ${d.suppressedBecause})` : ""}</li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </td>
                  <td className="py-2">
                    {!r ? <span className="flex items-center gap-1 text-neutral-400"><CircleDashed size={14} /> not run</span> : r.pass ? <span className="flex items-center gap-1 font-semibold text-emerald-700"><CheckCircle2 size={14} /> pass</span> : <span className="flex items-center gap-1 font-semibold text-[#E50010]"><XCircle size={14} /> fail</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      {/* Manual change */}
      <section className="mt-6 border border-neutral-200 p-5">
        <h2 className="text-sm font-semibold uppercase tracking-wider">Make a change yourself</h2>
        <p className="mt-1 text-neutral-600">Change any product as the retailer would. Watches by real shoppers (e.g. the demo member) react too – sign in in another tab to see the alert arrive live.</p>
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs">Product
            <select value={pid} onChange={(e) => { setPid(e.target.value); setColor(""); setSize(""); const p = state?.products.find((x) => x.id === e.target.value); setPrice(p ? String(p.price) : ""); }} className="w-[300px] border border-neutral-300 px-2 py-2">
              <option value="">Choose…</option>
              {state?.products.map((p) => <option key={p.id} value={p.id}>{p.title} – {formatINR(p.price)} ({p.id})</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs">New price (₹)
            <input value={price} onChange={(e) => setPrice(e.target.value.replace(/\D/g, ""))} className="w-28 border border-neutral-300 px-2 py-2" />
          </label>
          <button disabled={!pid || !price || Boolean(busy)} onClick={() => act("price", { action: "price", productId: pid, price: Number(price) })} className="bg-black px-4 py-2 text-xs font-semibold uppercase tracking-wider text-white disabled:opacity-40">Apply price</button>
          <span className="mx-2 h-8 w-px bg-neutral-200" />
          <label className="flex flex-col gap-1 text-xs">Colour
            <select value={variant?.colorName ?? ""} onChange={(e) => setColor(e.target.value)} disabled={!product} className="border border-neutral-300 px-2 py-2">
              {product?.variants.map((v) => <option key={v.colorName}>{v.colorName}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs">Size
            <select value={size} onChange={(e) => setSize(e.target.value)} disabled={!product} className="border border-neutral-300 px-2 py-2">
              <option value="">Choose…</option>
              {variant?.sizes.map((s) => <option key={s.size} value={s.size}>{s.size} (now {s.stock})</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs">New stock
            <input value={stock} onChange={(e) => setStock(e.target.value.replace(/\D/g, ""))} className="w-20 border border-neutral-300 px-2 py-2" />
          </label>
          <button disabled={!pid || !size || stock === "" || Boolean(busy)} onClick={() => act("stock", { action: "stock", productId: pid, colorName: variant?.colorName, size, stock: Number(stock) })} className="bg-black px-4 py-2 text-xs font-semibold uppercase tracking-wider text-white disabled:opacity-40">Set stock</button>
          <span className="mx-2 h-8 w-px bg-neutral-200" />
          <button disabled={Boolean(busy)} onClick={() => act("launch", { action: "launch", launch: "linenShirt" })} className="border border-black px-3 py-2 text-xs font-semibold uppercase tracking-wider disabled:opacity-40">Launch: Linen Resort Shirt</button>
          <button disabled={Boolean(busy)} onClick={() => act("launch", { action: "launch", launch: "partyDress" })} className="border border-black px-3 py-2 text-xs font-semibold uppercase tracking-wider disabled:opacity-40">Launch: Kids Party Dress</button>
        </div>
      </section>

      {/* Pipeline feeds */}
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Feed title="7 · Catalogue changes (Redis Stream)" count={state?.changes.length}>
          {state?.changes.map((c) => (
            <li key={c.id} className="py-2">
              <span className="mr-2 text-neutral-400">{t(c.at)}</span>
              <span className="mr-2 bg-neutral-100 px-1 font-semibold">{c.type}</span>
              {c.productTitle ?? c.productId}
              {c.oldPrice !== undefined && c.newPrice !== undefined && ` · ${formatINR(c.oldPrice)} → ${formatINR(c.newPrice)}`}
              {c.colorName && ` · ${c.colorName} ${c.size}: ${c.oldStock} → ${c.newStock}`}
              {c.saleName && ` · ${c.saleName}`}
              <span className="ml-2 text-neutral-400">({c.source})</span>
            </li>
          ))}
        </Feed>
        <Feed title="8 · Trigger engine decisions (fixed rules)" count={state?.decisions.length}>
          {state?.decisions.map((d, i) => (
            <li key={i} className="py-2">
              <span className="mr-2 text-neutral-400">{t(d.at)}</span>
              <span className={`mr-2 px-1 font-semibold ${OUTCOME_STYLE[d.outcome]}`}>{d.outcome}</span>
              <span className="font-semibold">{userName(d.userId).split(" (")[0]}</span>: {d.reason}
              {d.delivered && <span className="ml-1 text-emerald-700">→ alert sent</span>}
              {d.suppressedBecause && <span className="ml-1 text-amber-700">→ held: {d.suppressedBecause}</span>}
            </li>
          ))}
        </Feed>
        <Feed title="11 · Alerts sent (all shoppers)" count={state?.alerts.length}>
          {state?.alerts.map((a) => (
            <li key={a.id} className="py-2">
              <p><span className="mr-2 text-neutral-400">{t(a.createdAt)}</span><span className="font-semibold">{userName(a.userId).split(" (")[0]}</span> · {a.title} <span className="text-neutral-400">({a.type}, {a.channels.join(" + ")}, written by {a.writtenBy})</span></p>
              <p className="text-neutral-700">{a.message}</p>
              {a.suggestions.length > 0 && <p className="text-neutral-500">Similar: {a.suggestions.map((s) => `${s.title} ${formatINR(s.price)}`).join(" · ")}</p>}
              <p className="text-neutral-400">{[a.openedAt && "opened", a.clickedAt && "clicked", a.dismissedAt && "dismissed", a.purchasedAt && "bought"].filter(Boolean).join(" · ") || "not opened yet"}</p>
            </li>
          ))}
        </Feed>
        <Feed title="Email test inbox" count={state?.emails.length}>
          {state?.emails.map((m) => (
            <li key={m.id} className="py-2">
              <details>
                <summary className="cursor-pointer"><span className="mr-2 text-neutral-400">{t(m.sentAt)}</span><span className="font-semibold">{m.to}</span> · {m.subject}</summary>
                <pre className="mt-2 whitespace-pre-wrap bg-[#faf9f8] p-3 font-sans text-xs">{m.text}</pre>
              </details>
            </li>
          ))}
        </Feed>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1fr_2fr]">
        <section className="border border-neutral-200 p-5">
          <h2 className="text-sm font-semibold uppercase tracking-wider">12 · Response tracking</h2>
          <dl className="mt-3 grid grid-cols-[1fr_auto] gap-y-1.5 text-xs">
            {["watch_created", "watch_cancelled", "alert_delivered", "alert_suppressed", "email_sent", "alert_opened", "alert_clicked", "alert_dismissed", "purchased_after_alert"].map((k) => (
              <div key={k} className="contents"><dt className="text-neutral-600">{k.replace(/_/g, " ")}</dt><dd className="text-right font-semibold">{state?.funnel[k] ?? 0}</dd></div>
            ))}
          </dl>
          <button onClick={() => act("clear_logs", { action: "clear_logs" })} className="mt-4 text-xs text-neutral-500 underline">Clear decision log, email inbox and counters</button>
        </section>
        <Feed title="3 · All watches" count={state?.watches.length}>
          {state?.watches.map((w) => (
            <li key={w.id} className="py-2">
              <span className="mr-2 bg-neutral-100 px-1 font-semibold">{w.status}</span>
              <span className="font-semibold">{userName(w.userId).split(" (")[0]}</span>{w.simulated ? <span className="text-neutral-400"> (simulated)</span> : ""}: {w.summary}
              <span className="ml-1 text-neutral-400">· “{w.requestText}” · {w.understoodBy}</span>
            </li>
          ))}
        </Feed>
      </div>

      <p className="mt-8 text-xs text-neutral-500">
        Shopper side: <Link href="/watchlist" className="underline">My Watchlist</Link> · sign in as the demo member (member@linea.demo / hmindia2026) and use the concierge on any product page.
      </p>
    </div>
  );
}

function Feed({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section className="border border-neutral-200 p-5">
      <h2 className="text-sm font-semibold uppercase tracking-wider">{title} <span className="font-normal text-neutral-400">({count ?? 0})</span></h2>
      <ul className="mt-2 max-h-[360px] divide-y divide-neutral-100 overflow-y-auto text-xs">{children}</ul>
    </section>
  );
}
