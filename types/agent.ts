// ─────────────────────────────────────────────────────────────────────────────
// LINEA Shopping Agent – shared types (server + browser)
//
// Mirrors the six-layer design in the progress report:
//   B. Watchlist capture  → Watch, ParsedRequest, AgentReply
//   C. Retailer core      → CatalogueChange
//   D. Intelligence       → EngineDecision, ShopperInsights
//   E. Engagement         → AgentAlert, EmailMessage
//   F. Measurement        → AgentResponseKind
// ─────────────────────────────────────────────────────────────────────────────

export type AgentChannel = "web" | "whatsapp" | "console" | "lab";

export type WatchKind = "product" | "launch";
export type WatchStatus = "active" | "paused" | "fulfilled" | "expired" | "cancelled";

export interface WatchConditions {
  /** Alert when the selling price is at or below this amount (INR). */
  maxPrice?: number;
  /** Alert when the price is at least this % below the price when the watch was set. */
  minDiscountPercent?: number;
  /** Alert on any drop below the price when the watch was set. */
  anyPriceDrop?: boolean;
  /** The chosen size / colour must be in stock. */
  needsStock: boolean;
}

export interface LaunchCriteria {
  department?: string;
  subcategory?: string;
  keywords: string[];
}

export interface Watch {
  id: string;
  userId: string;
  kind: WatchKind;
  status: WatchStatus;
  channel: AgentChannel;
  requestText: string;
  /** Plain-language confirmation of what the agent understood. */
  summary: string;
  productId?: string;
  productSlug?: string;
  productTitle?: string;
  productImageUrl?: string;
  colorName?: string;
  size?: string;
  launch?: LaunchCriteria;
  conditions: WatchConditions;
  priceAtCreation?: number;
  /** Fields the agent filled in from the shopper profile (e.g. saved size). */
  filledFromProfile: string[];
  understoodBy: "ai" | "rules" | "form";
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  lastOutcomeKey?: string;
  lastAlertAt?: string;
  alertCount: number;
  /** Launch watches: products already alerted, so each launch is announced once. */
  notifiedProductIds?: string[];
}

/** Structured output of the Intent Understanding Service (fixed format). */
export interface ParsedRequest {
  intent: "create_watch" | "list_watches" | "find_similar" | "find_products" | "help" | "other";
  watchKind?: WatchKind;
  /** "current" = the product the shopper is looking at; "named" = one of the candidates. */
  productRef?: "current" | "named" | "none";
  productId?: string | null;
  colorName?: string | null;
  size?: string | null;
  maxPrice?: number | null;
  minDiscountPercent?: number | null;
  anyPriceDrop?: boolean;
  wantsStock?: boolean;
  launch?: { department?: string | null; subcategory?: string | null; keywords?: string[] } | null;
  durationDays?: number | null;
}

export interface ProductMini {
  productId: string;
  slug: string;
  title: string;
  price: number;
  originalPrice?: number;
  imageUrl: string;
  colorName?: string;
  size?: string;
  why?: string;
}

export interface AgentReply {
  text: string;
  watch?: Watch;
  watches?: Watch[];
  products?: ProductMini[];
  /** One short follow-up question, with tappable options. */
  question?: { field: "product" | "size" | "colour" | "condition"; options: string[] };
  needsLogin?: boolean;
  understoodBy?: "ai" | "rules";
}

export interface ConciergeContext {
  productId?: string;
  colorName?: string;
  size?: string;
}

// ── Catalogue change events (component 7) ───────────────────────────────────

export type CatalogueChangeType =
  | "price_drop"
  | "price_rise"
  | "back_in_stock"
  | "sold_out"
  | "stock_change"
  | "new_launch";

export interface CatalogueChange {
  id?: string; // Redis Stream entry id
  type: CatalogueChangeType;
  productId: string;
  productTitle?: string;
  colorName?: string;
  size?: string;
  oldPrice?: number;
  newPrice?: number;
  oldStock?: number;
  newStock?: number;
  saleName?: string;
  source: "lab" | "script" | "order" | "retailer";
  at: string;
}

// ── Monitoring & trigger engine (component 8) ───────────────────────────────

export type EngineOutcome = "match" | "near_miss" | "unavailable" | "no_match" | "skipped";

export type AlertType =
  | "price_drop"
  | "back_in_stock"
  | "price_and_stock"
  | "new_launch"
  | "near_miss"
  | "substitute";

export interface EngineDecision {
  changeId: string;
  changeType: CatalogueChangeType;
  productId: string;
  watchId: string;
  userId: string;
  outcome: EngineOutcome;
  alertType?: AlertType;
  /** Rule-based explanation – always present, never written by the AI model. */
  reason: string;
  delivered?: boolean;
  suppressedBecause?: string;
  alertId?: string;
  at: string;
}

// ── Alerts (component 11) ───────────────────────────────────────────────────

export interface AgentAlert {
  id: string;
  userId: string;
  watchId: string;
  type: AlertType;
  title: string;
  message: string;
  reason: string;
  product?: ProductMini;
  suggestions: ProductMini[];
  channels: ("in_app" | "email")[];
  writtenBy: "ai" | "template";
  changeId?: string;
  createdAt: string;
  openedAt?: string;
  clickedAt?: string;
  dismissedAt?: string;
  purchasedAt?: string;
}

export interface EmailMessage {
  id: string;
  to: string;
  userId: string;
  subject: string;
  text: string;
  alertId: string;
  sentAt: string;
}

// ── Shopper insights (component 10) ─────────────────────────────────────────

export interface ShopperInsights {
  userId: string;
  sizes: { top?: string; bottom?: string; mostChosen?: string };
  budget?: { typical: number; basis: string };
  favouriteDepartments: string[];
  favouriteCategories: string[];
  favouriteColours: string[];
  priceSensitivity: "high" | "medium" | "low" | "unknown";
  bestHour?: { hour: number; basis: string };
  emailAlerts: boolean;
  activity: { productViews: number; purchases: number; watches: number; alertsOpened: number };
  proactive: ProactiveSuggestion[];
}

export interface ProactiveSuggestion {
  productId: string;
  slug: string;
  title: string;
  imageUrl: string;
  price: number;
  /** Request text the shopper can send to the concierge with one tap. */
  request: string;
  why: string;
}

// ── Response tracking (component 12) ────────────────────────────────────────

export type AgentResponseKind =
  | "watch_created"
  | "watch_cancelled"
  | "alert_delivered"
  | "alert_suppressed"
  | "alert_opened"
  | "alert_clicked"
  | "alert_dismissed"
  | "purchased_after_alert"
  | "email_sent";
