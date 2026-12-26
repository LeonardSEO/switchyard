import type { ModelCapabilities } from "@vepando/switchyard-core";

/**
 * Structural types for the bits of Pi's extension API we use.
 *
 * Deliberately not importing `@earendil-works/pi-coding-agent`: the adapter
 * should not drag a coding agent into its dependency tree, and structural
 * typing is enough for setModel/setThinkingLevel plus two events.
 */

export interface PiModelLike {
  id: string;
  provider: string;
  name?: string;
}

export interface PiModelRegistryLike {
  getAvailable(): PiModelLike[];
  find?(provider: string, id: string): PiModelLike | undefined;
  /**
   * Resolved credential, headers and base URL for a provider. Async in Pi, and
   * shaped `{ auth: { apiKey, headers, baseUrl } }`. This is how the adapter
   * avoids ever asking the user for a second API key.
   */
  getProviderAuth?(providerId: string): Promise<ProviderAuthResultLike | undefined>;
  getApiKeyForProvider?(providerId: string): Promise<string | undefined>;
}

export interface ResolvedAuthLike {
  apiKey?: string;
  headers?: Record<string, string>;
  baseUrl?: string;
}

export interface ProviderAuthResultLike {
  auth?: ResolvedAuthLike;
  source?: string;
}

export interface PiContextLike {
  modelRegistry: PiModelRegistryLike;
  /** Current model. OMP and recent Pi releases expose this to extensions. */
  model?: PiModelLike;
  cwd?: string;
  getContextUsage?(): {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  };
  ui?: { notify?(message: string, level?: string): void };
}

export interface PiContextFileLike {
  path?: string;
  content?: string;
}

export interface PiBeforeAgentStartEventLike {
  prompt?: string;
  /** OMP only: "revive" announces a woken subagent and carries no task. */
  reason?: "prompt" | "revive";
  images?: unknown[];
  /** Pi only; OMP exposes the tools through getActiveTools() instead. */
  systemPromptOptions?: {
    cwd?: string;
    contextFiles?: PiContextFileLike[];
    selectedTools?: string[];
  };
}

export interface PiCommandLike {
  description?: string;
  handler(args: string, ctx: PiContextLike): Promise<void>;
}

export interface PiApiLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, handler: (event: any, ctx: PiContextLike) => unknown): void;
  setModel(model: PiModelLike): Promise<boolean> | boolean;
  setThinkingLevel(level: string): void | Promise<void>;
  getThinkingLevel?(): string | undefined;
  getActiveTools?(): string[];
  registerCommand?(name: string, command: PiCommandLike): void;
  registerProvider?(name: string, config: PiProviderConfigLike): void;
}

export interface PiProviderConfigLike {
  baseUrl: string;
  apiKey: string;
  api: "openai-completions";
  models: Array<{
    id: string;
    name: string;
    reasoning: boolean;
    input: Array<"text" | "image">;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
    contextWindow: number;
    maxTokens: number;
  }>;
}

/**
 * Map a Switchyard catalog entry onto a model Pi can actually run.
 *
 * Our ids are OpenRouter ids ("deepseek/deepseek-v4-flash-0731") while Pi's
 * registry stores them under provider "openrouter" with the same id. Codex
 * roster entries ("codex-sol") have to be matched by name, since the Codex CLI
 * names them differently again.
 *
 * The same id can exist under several providers with different prices and
 * credentials, so the provider that Switchyard scored wins. Another provider is
 * used only when it is the single match, and never for subscription capacity:
 * that would bill work we priced as already paid for.
 */
export function matchPiModel(model: ModelCapabilities, available: PiModelLike[]): PiModelLike | undefined {
  const intended = available.filter((p) => p.provider === model.executionProvider);
  const match = matchWithin(model, intended);
  if (match || (model.executionProvider && model.pricing.kind === "subscription")) return match;
  return matchWithin(model, available);
}

function matchWithin(model: ModelCapabilities, available: PiModelLike[]): PiModelLike | undefined {
  const exact = available.filter((p) => p.id === model.id);
  if (exact.length > 0) return onlyProvider(exact);

  const bySuffix = available.filter(
    (p) => p.id.endsWith(`/${model.id}`) || model.id.endsWith(`/${p.id}`),
  );
  if (bySuffix.length > 0) return onlyProvider(bySuffix);

  const token = normalise(model.displayName ?? model.id.split("/").pop() ?? model.id);
  if (!token) return undefined;
  return onlyProvider(
    available.filter((p) => {
      const name = normalise(p.name ?? p.id);
      if (name === token) return true;
      if (model.provider !== "codex-subscription") return false;
      return tokens(p.name ?? p.id).includes(token);
    }),
  );
}

/** Ambiguous across providers means no match; within one, the newest version. */
function onlyProvider(matches: PiModelLike[]): PiModelLike | undefined {
  if (new Set(matches.map((p) => p.provider)).size !== 1) return undefined;
  return [...matches].sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }))[0];
}

function normalise(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function tokens(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map(normalise)
    .filter(Boolean);
}
