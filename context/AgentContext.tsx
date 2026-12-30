"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { InventoryEvent } from "@/types/store";
import type { AgentAlert, ConciergeContext } from "@/types/agent";
import { useAuth } from "./AuthContext";
import { useInventoryStream } from "@/hooks/useInventoryStream";

// Client state for the shopping agent: the concierge panel, the product the
// shopper is looking at, and the in-app alert inbox (live via SSE AGENT_ALERT).

export interface PageProduct extends ConciergeContext {
  title?: string;
  sizes?: string[];
  soldOutSizes?: string[];
}

interface AgentContextValue {
  open: boolean;
  setOpen: (v: boolean) => void;
  openConcierge: (opts?: { prefill?: string; send?: string }) => void;
  pageProduct: PageProduct | null;
  setPageProduct: (p: PageProduct | null) => void;
  prefill: string;
  pendingSend: string | null;
  consumeSend: () => string | null;
  alerts: AgentAlert[];
  unread: number;
  refreshInbox: () => Promise<void>;
  markAlert: (id: string, action: "opened" | "clicked" | "dismissed") => Promise<void>;
  newAlertToast: AgentAlert | null;
  clearToast: () => void;
}

const AgentCtx = createContext<AgentContextValue | null>(null);

export function AgentProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [pageProduct, setPageProduct] = useState<PageProduct | null>(null);
  const [prefill, setPrefill] = useState("");
  const [pendingSend, setPendingSend] = useState<string | null>(null);
  const [alerts, setAlerts] = useState<AgentAlert[]>([]);
  const [newAlertToast, setToast] = useState<AgentAlert | null>(null);

  const refreshInbox = useCallback(async () => {
    if (!user) {
      setAlerts([]);
      return;
    }
    try {
      const res = await fetch("/api/agent/inbox", { cache: "no-store" });
      const data = (await res.json()) as { alerts: AgentAlert[] };
      setAlerts(data.alerts ?? []);
    } catch {
      /* ignore */
    }
  }, [user]);

  useEffect(() => {
    void refreshInbox();
  }, [refreshInbox]);

  // A new alert for this shopper arrives over the live stream
  const onEvent = useCallback(
    async (e: InventoryEvent) => {
      if (e.type !== "AGENT_ALERT" || !user || e.userId !== user.id) return;
      try {
        const res = await fetch("/api/agent/inbox", { cache: "no-store" });
        const data = (await res.json()) as { alerts: AgentAlert[] };
        setAlerts(data.alerts ?? []);
        const fresh = data.alerts?.find((a) => a.id === e.alertId);
        if (fresh) setToast(fresh);
      } catch {
        /* ignore */
      }
    },
    [user]
  );
  useInventoryStream(onEvent);

  const markAlert = useCallback(async (id: string, action: "opened" | "clicked" | "dismissed") => {
    const now = new Date().toISOString();
    setAlerts((list) =>
      list.map((a) =>
        a.id !== id ? a : action === "opened" ? { ...a, openedAt: a.openedAt ?? now } : action === "clicked" ? { ...a, clickedAt: a.clickedAt ?? now, openedAt: a.openedAt ?? now } : { ...a, dismissedAt: a.dismissedAt ?? now }
      )
    );
    await fetch(`/api/agent/inbox/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
      keepalive: true,
    }).catch(() => {});
  }, []);

  const openConcierge = useCallback((opts: { prefill?: string; send?: string } = {}) => {
    setPrefill(opts.prefill ?? "");
    setPendingSend(opts.send ?? null);
    setOpen(true);
  }, []);

  const consumeSend = useCallback(() => {
    const s = pendingSend;
    setPendingSend(null);
    return s;
  }, [pendingSend]);

  const unread = alerts.filter((a) => !a.openedAt && !a.dismissedAt).length;

  const value = useMemo<AgentContextValue>(
    () => ({
      open, setOpen, openConcierge, pageProduct, setPageProduct, prefill, pendingSend, consumeSend,
      alerts, unread, refreshInbox, markAlert, newAlertToast, clearToast: () => setToast(null),
    }),
    [open, openConcierge, pageProduct, prefill, pendingSend, consumeSend, alerts, unread, refreshInbox, markAlert, newAlertToast]
  );
  return <AgentCtx.Provider value={value}>{children}</AgentCtx.Provider>;
}

export function useAgent(): AgentContextValue {
  const ctx = useContext(AgentCtx);
  if (!ctx) throw new Error("useAgent must be used inside <AgentProvider>");
  return ctx;
}
