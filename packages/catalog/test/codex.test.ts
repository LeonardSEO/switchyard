import { describe, expect, it } from "vitest";
import {
  CodexAuthUsageSource,
  ManualUsageFileSource,
  codexAuthPath,
  readCodexUsage,
} from "../src/codex-usage";
import {
  CodexSubscriptionSource,
  defaultCodexModels,
  matchCapability,
  resolveRoster,
} from "../src/index";
import { executeCodexRequest } from "../src/codex-exec";
import type { ModelCapabilities } from "@vepando/switchyard-core";

const sse = (...events: unknown[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")).body;

const auth = {
  auth_mode: "chatgpt",
  tokens: { access_token: "token", account_id: "acct_1" },
};

const usageBody = {
  plan_type: "pro",
  rate_limit: {
    allowed: true,
    primary_window: {
      used_percent: 20,
      limit_window_seconds: 604800,
      reset_after_seconds: 302400,
      reset_at: 1789805393,
    },
  },
  model_usage: { "gpt-6-astra": { available: false } },
};

describe("codex usage", () => {
  it("reads quota from the codex login, not from a third-party app", async () => {
    const src = new CodexAuthUsageSource({
      readAuth: async () => auth,
      fetchFn: (async () => ({
        ok: true,
        status: 200,
        json: async () => usageBody,
      })) as never,
    });
    const reading = await src.read();
    expect(reading.usage?.remainingFraction).toBeCloseTo(0.8);
    // Half the window gone: 302400 of 604800 seconds.
    expect(reading.usage?.windowElapsedFraction).toBeCloseTo(0.5);
    expect(reading.usage?.resetsAtMs).toBe(1789805393000);
    expect(reading.modelAvailability?.["gpt-6-astra"]).toBe(false);
    expect(reading.planType).toBe("pro");
    expect(reading.source).toBe("codex-auth");
  });

  it("reports unknown instead of inventing a number when there is no login", async () => {
    const src = new CodexAuthUsageSource({
      readAuth: async () => {
        throw new Error("missing");
      },
    });
    const reading = await src.read();
    expect(reading.usage).toBeUndefined();
    expect(reading.note).toContain("no codex login");
  });

  it("refuses an API-key login: that is not ChatGPT quota", async () => {
    const src = new CodexAuthUsageSource({
      readAuth: async () => ({ auth_mode: "apikey", tokens: { access_token: "k" } }),
    });
    const reading = await src.read();
    expect(reading.usage).toBeUndefined();
    expect(reading.note).toContain("not a ChatGPT login");
  });

  it("falls through the chain and reports every reason", async () => {
    const reading = await readCodexUsage([
      new CodexAuthUsageSource({
        readAuth: async () => {
          throw new Error("missing");
        },
      }),
      new ManualUsageFileSource("/nonexistent/codex-usage.json"),
    ]);
    expect(reading.usage).toBeUndefined();
    expect(reading.source).toBe("none");
    expect(reading.note).toContain("codex-auth");
    expect(reading.note).toContain("file");
  });

  it("puts the auth file under the user home on every platform", () => {
    expect(codexAuthPath()).toContain(".codex");
  });
});

describe("codex roster resolution", () => {
  const catalog: ModelCapabilities[] = [
    {
      id: "openai/gpt-5.6-luna",
      provider: "openai",
      tier: "large",
      capabilityScore: 0.714,
      maxContextTokens: 1_050_000,
      pricing: {
        kind: "api",
        inputPer1M: { known: true, value: 0.2 },
        outputPer1M: { known: true, value: 0.8 },
      },
    },
    {
      id: "openai/gpt-5.6-luna:batch",
      provider: "openai",
      tier: "large",
      batchOnly: true,
      capabilityScore: 0.714,
      pricing: {
        kind: "api",
        inputPer1M: { known: true, value: 0.1 },
        outputPer1M: { known: true, value: 0.4 },
      },
    },
  ];

  it("takes the measured benchmark instead of the declared guess", () => {
    const luna = defaultCodexModels.find((m) => m.id === "codex-luna")!;
    const match = matchCapability(luna, catalog);
    expect(match.origin).toBe("benchmark");
    expect(match.capability).toBeCloseTo(0.714);
    // Cheaper :batch twin must not be the identity we adopt.
    expect(match.matchedCatalogId).toBe("openai/gpt-5.6-luna");
  });

  it("falls back to declared, then unknown, when nothing matches", () => {
    const luna = defaultCodexModels.find((m) => m.id === "codex-luna")!;
    expect(matchCapability(luna, []).origin).toBe("declared");
    expect(matchCapability({ ...luna, declaredCapability: undefined }, []).origin).toBe("unknown");
  });

  it("rewrites the roster with resolved scores", () => {
    const { specs } = resolveRoster(defaultCodexModels, catalog);
    expect(specs.find((s) => s.id === "codex-luna")?.declaredCapability).toBeCloseTo(0.714);
  });
});

describe("codex execution request", () => {
  it("preserves instructions and output limits", async () => {
    let sent: Record<string, unknown> | undefined;
    await executeCodexRequest(
      {
        messages: [
          { role: "system", content: "System rules" },
          { role: "developer", content: "Repository rules" },
          { role: "user", content: "Do the work" },
        ],
        max_tokens: 321,
      },
      {
        id: "codex-sol",
        provider: "codex-subscription",
        tier: "large",
        pricing: {
          kind: "subscription",
          inputPer1M: { known: false },
          outputPer1M: { known: false },
          planAmortizedPer1M: { known: true, value: 0.5 },
        },
      },
      {
        readAuth: async () => ({ accessToken: "token" }),
        fetchFn: (async (_url: unknown, init: { body?: string }) => {
          sent = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
          return {
            ok: true,
            body: sse({ type: "response.output_text.delta", delta: "done" }),
          } as Response;
        }) as typeof fetch,
      },
    );

    expect(sent?.instructions).toBe("System rules\n\nRepository rules");
    expect(sent?.max_output_tokens).toBe(321);
    expect(JSON.stringify(sent?.input)).toContain("Do the work");
  });
});

describe("audit regressions", () => {
  const codexModel = (id: string, executionId?: string): ModelCapabilities => ({
    id,
    provider: "codex-subscription",
    executionId,
    tier: "large",
    pricing: { kind: "subscription", inputPer1M: { known: false }, outputPer1M: { known: false } },
  });

  async function execute(
    events: unknown[],
    model = codexModel("codex-sol"),
    request: Record<string, unknown> = {},
    effort?: "minimal" | "xhigh",
  ) {
    let sent: Record<string, any> = {};
    const result = await executeCodexRequest(
      { messages: [{ role: "user", content: "x" }], ...request },
      model,
      {
        effort,
        readAuth: async () => ({ accessToken: "token" }),
        fetchFn: (async (_url: unknown, init: { body: string }) => {
          sent = JSON.parse(init.body);
          return { ok: true, body: sse(...events) };
        }) as never,
      },
    );
    return { ...result, sent };
  }
  const ok = { type: "response.output_text.delta", delta: "hi" };

  it("throws on a failed or empty response so the caller can fail over", async () => {
    const failed = { type: "response.failed", response: { error: { message: "overloaded" } } };
    await expect(execute([ok, failed])).rejects.toThrow("overloaded");
    await expect(execute([{ type: "response.completed" }])).rejects.toThrow("no text");
  });

  it("sends the routed effort in a form Codex accepts, unless the caller chose one", async () => {
    expect((await execute([ok], undefined, {}, "xhigh")).sent.reasoning).toEqual({ effort: "xhigh" });
    expect((await execute([ok], undefined, {}, "minimal")).sent.reasoning).toEqual({ effort: "low" });
    const chosen = await execute([ok], undefined, { reasoning_effort: "medium" }, "xhigh");
    expect(chosen.sent.reasoning).toEqual({ effort: "medium" });
  });

  it("runs the model version whose benchmark it was scored on", async () => {
    const catalog: ModelCapabilities[] = [
      {
        id: "openai/gpt-6.3-astra",
        provider: "openai",
        tier: "large",
        capabilityScore: 0.73,
        pricing: { kind: "api", inputPer1M: { known: true, value: 8 }, outputPer1M: { known: true, value: 40 } },
      },
    ];
    const { specs } = resolveRoster(defaultCodexModels, catalog);
    const { models } = new CodexSubscriptionSource(specs).list();
    const astra = models.find((m) => m.id === "codex-astra")!;
    expect(astra.capabilityScore).toBe(0.73);
    expect((await execute([ok], astra)).sent.model).toBe("gpt-6.3-astra");
    expect((await execute([ok], codexModel("codex-astra"))).sent.model).toBe("gpt-6-astra");
  });

  it("reports the tightest quota window and an exhausted account", async () => {
    const reading = await new CodexAuthUsageSource({
      readAuth: async () => auth,
      fetchFn: (async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          rate_limit: {
            allowed: false,
            limit_reached: true,
            primary_window: { used_percent: 5, limit_window_seconds: 18000 },
            secondary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: 9 },
          },
        }),
      })) as never,
    }).read();
    expect(reading.usage?.remainingFraction).toBe(0);
    const { capacity } = new CodexSubscriptionSource(
      defaultCodexModels,
      { hasBinary: true, hasLogin: true },
      reading,
    ).list();
    expect(capacity["codex-sol"]).toMatchObject({ available: false, unavailableUntilMs: 9000 });
  });
});
