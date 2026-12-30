import "server-only";

// ─────────────────────────────────────────────────────────────────────────────
// Outside service: the AI language model.
//
// Used for exactly two jobs (report, section 3):
//   1. understanding what the shopper typed  → callStructured()
//   2. writing the alert message             → callText()
// It never decides whether an alert is sent. Every call has a timeout and
// returns null on any failure, so callers fall back to rules / templates.
//
// Provider: Anthropic Messages API (set ANTHROPIC_API_KEY). Swap this file to
// change provider; nothing else depends on it.
// ─────────────────────────────────────────────────────────────────────────────

const API_URL = "https://api.anthropic.com/v1/messages";
const MODEL = process.env.AGENT_LLM_MODEL || "claude-haiku-5-5";
const TIMEOUT_MS = Number(process.env.AGENT_LLM_TIMEOUT_MS || 12000);

export function aiEnabled(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY) && process.env.AGENT_AI_DISABLED !== "1";
}

export function aiModelName(): string {
  return aiEnabled() ? MODEL : "rules only (no ANTHROPIC_API_KEY)";
}

interface AnthropicContent {
  type: string;
  text?: string;
  name?: string;
  input?: unknown;
}

async function post(body: Record<string, unknown>): Promise<AnthropicContent[] | null> {
  if (!aiEnabled()) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(API_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY as string,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ model: MODEL, ...body }),
      signal: controller.signal,
      cache: "no-store",
    });
    if (!res.ok) {
      console.error(`[agent:llm] ${res.status} ${(await res.text()).slice(0, 300)}`);
      return null;
    }
    const data = (await res.json()) as { content?: AnthropicContent[] };
    return data.content ?? null;
  } catch (err) {
    console.error("[agent:llm] request failed:", (err as Error).message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Forces the model to answer through one tool whose input schema is the fixed output format. */
export async function callStructured<T>(opts: {
  system: string;
  user: string;
  toolName: string;
  toolDescription: string;
  schema: Record<string, unknown>;
  maxTokens?: number;
}): Promise<T | null> {
  const content = await post({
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

export async function callText(opts: { system: string; user: string; maxTokens?: number }): Promise<string | null> {
  const content = await post({
    max_tokens: opts.maxTokens ?? 200,
    temperature: 0.4,
    system: opts.system,
    messages: [{ role: "user", content: opts.user }],
  });
  const text = content?.filter((c) => c.type === "text").map((c) => c.text ?? "").join("").trim();
  return text ? text : null;
}
