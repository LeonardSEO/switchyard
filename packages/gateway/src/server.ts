import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  ClassificationCache,
  DEFAULT_CONTEXT_TOKENS,
  defaultClassifierFloors,
  DecisionClassifier,
  escalationFromEnv,
  firstAnswer,
  KeywordClassifier,
  rankClassifierCandidates,
  ModelClassifier,
  route,
  type RouteOptions,
  type Classification,
  type Classifier,
  type CompletionFn,
  type DecisionFn,
  attributionHeaders,
  type Attribution,
  type CapacityState,
  type TaskSpec,
  type ModelCapabilities,
  type ReasoningEffort,
} from "@vepando/switchyard-core";
import { buildSnapshot, executeCodexRequest } from "@vepando/switchyard-catalog";
import {
  createOpenRouterCompletion,
  createOpenRouterDecision,
  defaultDecisionModel,
} from "@vepando/switchyard-provider-openrouter";
import {
  estimateContextTokens,
  extractObjective,
  hasImages,
  modelList,
  requestedTools,
  requiresApiExecution,
  rewriteRequest,
  type ChatRequest,
} from "./router.js";
import { HttpError, readBody, rejectForeignCaller, requireJson } from "./guard.js";

export interface GatewayOptions
  extends Pick<RouteOptions, "failureCostByRisk" | "preferPaidCapacityFactor"> {
  port?: number;
  host?: string;
  /** Upstream for executed requests. Defaults to OpenRouter. */
  upstreamBaseUrl?: string;
  apiKey?: string;
  /** Pin only the chat-model fallback used when Jev cannot classify. */
  classifierModel?: string;
  /** OpenRouter Decisions model that classifies tasks; also SWITCHYARD_DECISION_MODEL. */
  decisionModel?: string;
  /** Compatible OpenRouter Decisions endpoint override. */
  decisionsBaseUrl?: string;
  /** Inject the decision transport for tests or embedding. */
  decisionFn?: DecisionFn;
  /** Skip AI classification and use the deterministic path. */
  escalation?: "always" | "uncertain" | "never";
  freshnessMs?: number;
  now?: () => number;
  /** Inject the model pool (tests, offline use) instead of fetching it. */
  models?: ModelCapabilities[];
  capacity?: Record<string, CapacityState>;
  /** Override the default OpenRouter app attribution. */
  attribution?: Attribution;
  /** Execute a subscription-routed request (injectable for tests). */
  executeSubscription?: (
    messages: Array<{ role?: string; content?: unknown }>,
    model: ModelCapabilities,
    request?: ChatRequest,
    options?: { signal?: AbortSignal; effort?: ReasoningEffort },
  ) => Promise<{ text: string }>;
}

const DEFAULT_FRESHNESS_MS = 10 * 60 * 1000;

export interface Gateway {
  port: number;
  close: () => Promise<void>;
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}

/**
 * Minimal OpenAI-compatible gateway. It does not become the agent: it answers
 * "which model should run this request" and forwards everything else untouched.
 */
export async function createGateway(opts: GatewayOptions = {}): Promise<Gateway> {
  const upstream = (opts.upstreamBaseUrl ?? "https://openrouter.ai/api/v1").replace(/\/$/, "");
  const freshnessMs = opts.freshnessMs ?? DEFAULT_FRESHNESS_MS;
  const now = opts.now ?? Date.now;
  const escalation = opts.escalation ?? escalationFromEnv() ?? "always";
  const classifierModel = opts.classifierModel ?? process.env.SWITCHYARD_CLASSIFIER_MODEL;
  const decisionsBaseUrl = opts.decisionsBaseUrl ?? process.env.SWITCHYARD_DECISIONS_BASE_URL;

  const host = opts.host ?? "127.0.0.1";

  let loadedAt = 0;
  let models: ModelCapabilities[] = [];
  let capacity: Record<string, CapacityState> = {};
  const keyword = new KeywordClassifier();
  const chatCache = new ClassificationCache();
  let chatFallback: Classifier = keyword;

  /** Follows the catalog; the decision classifier around it keeps its cache. */
  const buildChatFallback = (available: ModelCapabilities[]): Classifier => {
    const api = available.filter((model) => model.pricing.kind === "api");
    const floors = {
      ...defaultClassifierFloors,
      minCapabilityScore: 0.5,
      allowReasoning: true,
    };
    const ranked = rankClassifierCandidates(api, floors, 5);
    const pinned = classifierModel
      ? api.find((model) => model.id === classifierModel)
      : undefined;
    const picked = pinned ?? ranked[0];
    if (!picked) return keyword;

    const ordered = [picked, ...ranked.filter((model) => model.id !== picked.id)];
    const complete: CompletionFn = (request) =>
      firstAnswer(ordered, (candidate, timeoutMs) =>
        createOpenRouterCompletion({
          apiKey: opts.apiKey,
          baseUrl: upstream,
          attribution: opts.attribution,
          timeoutMs,
        })({ ...request, model: candidate }),
      );
    return new ModelClassifier({
      models: api,
      modelId: picked.id,
      complete,
      cache: chatCache,
      escalation: "always",
      minSavingsFactor: 0,
    });
  };

  const decide =
    opts.decisionFn ??
    (opts.models && !decisionsBaseUrl
      ? undefined
      : createOpenRouterDecision({
          apiKey: opts.apiKey,
          baseUrl: upstream,
          decisionsBaseUrl,
          appUrl: opts.attribution?.referer,
          appTitle: opts.attribution?.title,
        }));
  const classifier: Classifier =
    escalation === "never" || !decide
      ? keyword
      : new DecisionClassifier({
          model: opts.decisionModel ?? defaultDecisionModel(),
          decide,
          fallback: { classify: (task) => chatFallback.classify(task) },
          escalation,
          now,
        });

  const refresh = async (force = false) => {
    if (!force && models.length > 0 && now() - loadedAt < freshnessMs) return;
    if (opts.models) {
      models = opts.models.filter(isExecutable);
      capacity = opts.capacity ?? {};
      loadedAt = now();
      chatFallback = buildChatFallback(models);
      return;
    }
    const snapshot = await buildSnapshot();
    models = snapshot.models.filter(isExecutable);
    capacity = snapshot.capacity;
    loadedAt = now();
    chatFallback = buildChatFallback(models);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    rejectForeignCaller(req, host);
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (url.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, models: models.length, loadedAt }));
      return;
    }

    if (url.pathname === "/v1/models" && req.method === "GET") {
      await refresh();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(modelList(models)));
      return;
    }

    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      requireJson(req);
      const raw = await readBody(req);
      let body: ChatRequest;
      try {
        body = JSON.parse(raw) as ChatRequest;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid JSON body" } }));
        return;
      }

      // Stop paying for tokens nobody is reading.
      const abandoned = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) abandoned.abort();
      });

      await refresh();
      const objective = extractObjective(body.messages) || "coding task";
      const classification = await classifier.classify({ objective });
      const candidates = requiresApiExecution(body)
        ? models.filter((model) => model.pricing.kind === "api")
        : models;
      const task: TaskSpec = {
        objective,
        // Raise the scorer's assumption, never lower it: a short first message is
        // not a cheap agent run, and pricing it as one favours the frontier.
        contextTokens: Math.max(DEFAULT_CONTEXT_TOKENS, estimateContextTokens(body)),
        requiredTools: requestedTools(body),
        requiresImageInput: hasImages(body),
      };
      const routeOptions: RouteOptions = {
        capacity,
        failureCostByRisk: opts.failureCostByRisk,
        preferPaidCapacityFactor: opts.preferPaidCapacityFactor,
      };
      let decision = route(task, candidates, classification, routeOptions);

      if (!decision.model) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: `switchyard: no viable model for ${decision.complexity}` },
          }),
        );
        return;
      }

      if (url.searchParams.has("explain") || body.model === "switchyard/explain") {
        sendExplanation(res, decision, classification);
        return;
      }

      // Subscription capacity runs on the Codex backend, not upstream.
      if (decision.model.pricing.kind === "subscription") {
        const run =
          opts.executeSubscription ??
          ((_messages, model, request, options) =>
            executeCodexRequest(request ?? { messages: _messages }, model, options));
        try {
          const result = await run(body.messages ?? [], decision.model, body, {
            signal: abandoned.signal,
            effort: decision.effort,
          });
          const payload = completion(body, decision.model, result.text);
          res.writeHead(200, {
            "content-type": body.stream ? "text/event-stream" : "application/json",
            "x-switchyard-model": decision.model.id,
            "x-switchyard-complexity": decision.complexity,
          });
          res.end(body.stream ? streamCompletion(payload, result.text) : JSON.stringify(payload));
          return;
        } catch (err) {
          if (abandoned.signal.aborted) return;
          // Fail over to API routing rather than break the turn.
          console.warn(`[switchyard] codex execution failed: ${(err as Error).message}`);
          decision = route(
            { ...task, skipModels: [decision.model.id] },
            models.filter((model) => model.pricing.kind === "api"),
            classification,
            routeOptions,
          );
          if (!decision.model) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "switchyard: Codex failed and no API fallback is available" } }));
            return;
          }
        }
      }

      const { body: forwarded } = rewriteRequest(body, decision.model, decision.effort);

      const upstreamRes = await fetch(`${upstream}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
          ...attributionHeaders(opts.attribution ?? {}),
        },
        body: JSON.stringify(forwarded),
        signal: abandoned.signal,
      });

      res.writeHead(upstreamRes.status, {
        "content-type":
          upstreamRes.headers.get("content-type") ?? "application/json",
        "x-switchyard-model": decision.model.id,
        "x-switchyard-complexity": decision.complexity,
      });

      if (upstreamRes.body) {
        await pipeline(Readable.fromWeb(upstreamRes.body as never), res);
      } else {
        res.end();
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  };

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      // Mid-stream there is no status left to send: cut the connection so the
      // client sees a failed response instead of a short one.
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      const status = err instanceof HttpError ? err.status : 500;
      res.writeHead(status, {
        "content-type": "application/json",
        ...(status === 413 ? { connection: "close" } : {}),
      });
      res.end(JSON.stringify({ error: { message: (err as Error).message } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, host, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : (opts.port ?? 0);

  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    handle,
  };
}

function completion(
  body: ChatRequest,
  model: ModelCapabilities,
  text: string,
) {
  return {
    id: `chatcmpl-switchyard-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model.id,
    choices: [
      { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

function sendExplanation(
  res: ServerResponse,
  decision: ReturnType<typeof route>,
  classification: Classification,
): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      model: decision.model?.id ?? null,
      complexity: decision.complexity,
      kind: decision.kind,
      effort: decision.effort,
      classifier: classification.source,
      candidates: decision.ranked.length,
    }),
  );
}

function streamCompletion(payload: ReturnType<typeof completion>, text: string): string {
  const base = {
    id: payload.id,
    object: "chat.completion.chunk",
    created: payload.created,
    model: payload.model,
  };
  const content = {
    ...base,
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  };
  const finished = {
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  };
  return `data: ${JSON.stringify(content)}\n\ndata: ${JSON.stringify(finished)}\n\ndata: [DONE]\n\n`;
}

/** Local models have their own endpoint, which this gateway does not forward to. */
function isExecutable(model: ModelCapabilities): boolean {
  return model.pricing.kind !== "local";
}
