import "server-only";

// ─────────────────────────────────────────────────────────────────────────────
// Outside service: the AI language model.
//
// Used for exactly two jobs (report, section 3):
//   1. understanding what the shopper typed  → callStructured()
//   2. writing the alert message             → callText()
// It never decides whether an alert is sent. Every call has a timeout and
// returns null on any failure (including a provider's free-tier rate limit),
// so callers fall back to rules / templates.
//
// Providers (pick with AGENT_LLM_PROVIDER, or by which key is set):
//   • groq      – free tier, open models (set GROQ_API_KEY)          [default if its key is set]
//   • anthropic – Claude (set ANTHROPIC_API_KEY)
// Nothing outside this file depends on the provider.
// ─────────────────────────────────────────────────────────────────────────────

type Provider = "groq" | "anthropic";

const TIMEOUT_MS = Number(process.env.AGENT_LLM_TIMEOUT_MS || 12000);
const DEFAULT_MODEL: Record<Provider, string> = {
  groq: "openai/gpt-oss-120b",
  anthropic: "claude-haiku-5-5",
};

function provider(): Provider | null {
  if (process.env.AGENT_AI_DISABLED === "1") return null;
  const wanted = (process.env.AGENT_LLM_PROVIDER || "").toLowerCase();
  if (wanted === "groq" && process.env.GROQ_API_KEY) return "groq";
  if (wanted === "anthropic" && process.env.ANTHROPIC_API_KEY) return "anthropic";
  if (process.env.GROQ_API_KEY) return "groq";
  if (process.env.ANTHROPIC_API_KEY) return "anthropic";
  return null;
}

function model(p: Provider): string {
  return process.env.AGENT_LLM_MODEL || DEFAULT_MODEL[p];
}

export function aiEnabled(): boolean {
  return provider() !== null;
}

export function aiModelName(): string {
  const p = provider();
  return p ? `${model(p)} (${p})` : "rules only (no GROQ_API_KEY or ANTHROPIC_API_KEY)";
}

async function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
      cache: "no-store",
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error(`[agent:llm] ${res.status} ${errText.slice(0, 300)}`);
      // Groq returns the model's attempted tool call when it fails its own schema check;
      // our validator checks every field anyway, so recover it instead of dropping the AI answer.
      try {
        const failed = (JSON.parse(errText) as { error?: { failed_generation?: string } }).error?.failed_generation;
        if (failed) return { recoveredToolCall: failed };
      } catch {
        /* not JSON */
      }
      return null;
    }
    return await res.json();
  } catch (err) {
    console.error("[agent:llm] request failed:", (err as Error).message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── Anthropic Messages API ──────────────────────────────────────────────────

interface AnthropicContent {
  type: string;
  text?: string;
  name?: string;
  input?: unknown;
}

async function anthropic(body: Record<string, unknown>): Promise<AnthropicContent[] | null> {
  const data = (await postJson(
    "https://api.anthropic.com/v1/messages",
    { "x-api-key": process.env.ANTHROPIC_API_KEY as string, "anthropic-version": "2023-06-01" },
    { model: model("anthropic"), ...body }
  )) as { content?: AnthropicContent[] } | null;
  return data?.content ?? null;
}

// ── Groq (OpenAI-compatible chat completions) ───────────────────────────────

interface GroqMessage {
  content?: string | null;
  recovered?: string;
  tool_calls?: { function?: { name?: string; arguments?: string } }[];
}

async function groq(body: Record<string, unknown>): Promise<GroqMessage | null> {
  const data = (await postJson(
    "https://api.groq.com/openai/v1/chat/completions",
    { authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    { model: model("groq"), reasoning_effort: "low", ...body }
  )) as { choices?: { message?: GroqMessage }[]; recoveredToolCall?: string } | null;
  if (data?.recoveredToolCall) return { recovered: data.recoveredToolCall };
  return data?.choices?.[0]?.message ?? null;
}

// Reasoning models spend part of the token budget thinking before they answer.
const groqTokens = (n: number) => Math.max(n, 1500);

// ── Public helpers ──────────────────────────────────────────────────────────

/** Forces the model to answer through one tool whose input schema is the fixed output format. */
export async function callStructured<T>(opts: {
  system: string;
  user: string;
  toolName: string;
  toolDescription: string;
  schema: Record<string, unknown>;
  maxTokens?: number;
}): Promise<T | null> {
  const p = provider();
  if (!p) return null;

  if (p === "anthropic") {
    const content = await anthropic({
      max_tokens: opts.maxTokens ?? 600,
      temperature: 0,
      system: opts.system,
      tools: [{ name: opts.toolName, description: opts.toolDescription, input_schema: opts.schema }],
      tool_choice: { type: "tool", name: opts.toolName },
      messages: [{ role: "user", content: opts.user }],
    });
    const block = content?.find((c) => c.type === "tool_use" && c.name === opts.toolName);
    return block?.input ? (block.input as T) : null;
  }

  const message = await groq({
    max_tokens: groqTokens(opts.maxTokens ?? 600),
    temperature: 0,
    messages: [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ],
    tools: [{ type: "function", function: { name: opts.toolName, description: opts.toolDescription, parameters: opts.schema } }],
    tool_choice: { type: "function", function: { name: opts.toolName } },
  });
  const call = message?.tool_calls?.find((c) => c.function?.name === opts.toolName);
  const raw = call?.function?.arguments ?? message?.recovered;
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    // failed_generation may be the whole call ({name, arguments}) or just the arguments
    const args = value && typeof value === "object" && "arguments" in value ? value.arguments : value;
    return (typeof args === "string" ? JSON.parse(args) : args) as T;
  } catch {
    return null;
  }
}

export async function callText(opts: { system: string; user: string; maxTokens?: number }): Promise<string | null> {
  const p = provider();
  if (!p) return null;

  if (p === "anthropic") {
    const content = await anthropic({
      max_tokens: opts.maxTokens ?? 200,
      temperature: 0.4,
      system: opts.system,
      messages: [{ role: "user", content: opts.user }],
    });
    const text = content?.filter((c) => c.type === "text").map((c) => c.text ?? "").join("").trim();
    return text ? text : null;
  }

  const message = await groq({
    max_tokens: groqTokens(opts.maxTokens ?? 200),
    temperature: 0.4,
    messages: [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ],
  });
  const text = (message?.content ?? "").trim();
  return text ? text : null;
}
