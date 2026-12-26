import type { ModelCapabilities, ReasoningEffort } from "@vepando/switchyard-core";

/**
 * Execute a chat request on a Codex subscription.
 *
 * The gateway needs this to make subscription capacity real outside Pi. It talks
 * to the same backend the Codex CLI uses, with the credential `codex login`
 * already stored — no new keys, no scraping. The backend requires `stream: true`
 * and `store: false`; non-streaming callers get the stream aggregated.
 *
 * This is an undocumented backend. If it changes, callers must fail over to API
 * routing rather than break the turn.
 */

export interface CodexAuth {
  accessToken?: string;
  accountId?: string;
}

export interface CodexExecOptions {
  authPath?: string;
  endpoint?: string;
  fetchFn?: typeof fetch;
  readAuth?: (path: string) => Promise<CodexAuth>;
  signal?: AbortSignal;
  effort?: ReasoningEffort;
}

export interface CodexResult {
  text: string;
  model: string;
}

export interface CodexChatRequest {
  messages?: Array<{ role?: string; content?: unknown }>;
  max_tokens?: number;
  /** An effort the caller chose itself; wins over the routed one. */
  reasoning_effort?: unknown;
}

const DEFAULT_ENDPOINT = "https://chatgpt.com/backend-api/codex/responses";

export function defaultAuthPath(home = process.env.HOME ?? "."): string {
  return `${process.env.CODEX_HOME ?? `${home}/.codex`}/auth.json`;
}

export async function readCodexAuth(path = defaultAuthPath()): Promise<CodexAuth> {
  try {
    const { readFile } = await import("node:fs/promises");
    const raw = JSON.parse(await readFile(path, "utf8")) as {
      tokens?: { access_token?: string; account_id?: string };
    };
    return { accessToken: raw.tokens?.access_token, accountId: raw.tokens?.account_id };
  } catch {
    return {};
  }
}

/** Map our roster ids (codex-sol) onto the backend's ids (gpt-5.6-sol). */
export function codexModelId(model: ModelCapabilities): string {
  if (model.executionId) return model.executionId;
  const id = model.id.startsWith("codex-") ? model.id.slice("codex-".length) : model.id;
  return id === "astra" ? "gpt-6-astra" : `gpt-5.6-${id}`; // There is no 5.6 Astra.
}

export async function executeCodex(
  messages: Array<{ role?: string; content?: unknown }>,
  model: ModelCapabilities,
  opts: CodexExecOptions = {},
): Promise<CodexResult> {
  return executeCodexRequest({ messages }, model, opts);
}

export async function executeCodexRequest(
  request: CodexChatRequest,
  model: ModelCapabilities,
  opts: CodexExecOptions = {},
): Promise<CodexResult> {
  const auth = await (opts.readAuth ?? readCodexAuth)(opts.authPath ?? defaultAuthPath());
  if (!auth.accessToken) throw new Error("no codex login");

  const effort = codexEffort(request.reasoning_effort ?? opts.effort);
  const fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  const res = await fetchFn(opts.endpoint ?? DEFAULT_ENDPOINT, {
    method: "POST",
    signal: opts.signal,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${auth.accessToken}`,
      ...(auth.accountId ? { "chatgpt-account-id": auth.accountId } : {}),
    },
    body: JSON.stringify({
      model: codexModelId(model),
      instructions: toCodexInstructions(request.messages ?? []),
      input: toCodexInput(request.messages ?? []),
      ...(request.max_tokens === undefined ? {} : { max_output_tokens: request.max_tokens }),
      ...(effort ? { reasoning: { effort } } : {}),
      stream: true,
      store: false,
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`codex backend ${res.status}: ${detail.slice(0, 120)}`);
  }
  const text = await collectText(res.body);
  if (!text) throw new Error("codex backend returned no text");
  return { text, model: codexModelId(model) };
}

/** Codex models accept low to max; the lightest routed effort has no equivalent. */
function codexEffort(effort: unknown): string | undefined {
  if (effort === "minimal") return "low";
  return ["low", "medium", "high", "xhigh", "max"].find((e) => e === effort);
}

function toCodexInstructions(messages: Array<{ role?: string; content?: unknown }>): string | undefined {
  const instructions = messages
    .filter((m) => m?.role === "system" || m?.role === "developer")
    .map((m) => flatten(m.content))
    .filter(Boolean)
    .join("\n\n");
  return instructions || undefined;
}

interface CodexEvent {
  type?: string;
  delta?: string;
  message?: string;
  response?: { error?: { message?: string } | null };
}

/** Aggregate an SSE stream into plain text. */
export async function collectText(
  body: ReadableStream<Uint8Array> | null | undefined,
): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let event: CodexEvent;
      try {
        event = JSON.parse(payload) as CodexEvent;
      } catch {
        continue; // Not a JSON frame.
      }
      if (event.type === "response.failed" || event.type === "error") {
        const message = event.response?.error?.message ?? event.message ?? "unknown error";
        throw new Error(`codex response failed: ${message.slice(0, 120)}`);
      }
      if (event.type === "response.output_text.delta" && event.delta) text += event.delta;
    }
  }
  return text;
}

function toCodexInput(messages: Array<{ role?: string; content?: unknown }>) {
  return messages
    .filter((m) => m?.role === "user" || m?.role === "assistant")
    .map((m) => ({
      type: "message",
      role: m.role,
      content: [{ type: m.role === "assistant" ? "output_text" : "input_text", text: flatten(m.content) }],
    }));
}

function flatten(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "string" ? part : ((part as { text?: string })?.text ?? "")))
    .filter(Boolean)
    .join("\n");
}
