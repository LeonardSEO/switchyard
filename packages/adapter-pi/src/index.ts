import {
  DEFAULT_DECISION_CACHE_TTL_MS,
  DecisionClassifier,
  escalationFromEnv,
  firstAnswer,
  effectiveInputPer1M,
  KeywordClassifier,
  ModelClassifier,
  defaultClassifierFloors,
  pickCheapestClassifier,
  rankClassifierCandidates,
  route,
  type Classification,
  type Classifier,
  type CompletionFn,
  type ModelCapabilities,
  type RouteOptions,
  type RoutingSignal,
  type TaskSpec,
} from "@vepando/switchyard-core";
import {
  createOpenRouterDecision,
  defaultDecisionModel,
} from "@vepando/switchyard-provider-openrouter";
import { createHash, randomUUID } from "node:crypto";
import type { Snapshot } from "@vepando/switchyard-catalog";
import { signalsFromCatalog } from "@vepando/switchyard-catalog";
import type {
  PiApiLike,
  PiBeforeAgentStartEventLike,
  PiContextLike,
  PiModelLike,
} from "./pi.js";
import { matchPiModel } from "./pi.js";
import { buildProjectContext } from "./project-context.js";
import { ClassifierHttpError, createPiCompletion, resolvePiOpenRouterAuth } from "./completion.js";
import {
  appendOutcome,
  judgeRunStatus,
  outcomesPath,
  readOutcomes,
  signalsFromOutcomes,
  type OutcomeStatus,
} from "./outcomes.js";
import {
  clearClassificationCache,
  diskCacheKey,
  loadCache,
  loadFailures,
  loadLatencies,
  recordFailure,
  recordLatency,
  saveCache,
} from "./store.js";

export * from "./pi.js";
export * from "./outcomes.js";
export * from "./store.js";
export * from "./completion.js";
export * from "./project-context.js";

export interface AdapterOptions
  extends Pick<RouteOptions, "failureCostByRisk" | "preferPaidCapacityFactor"> {
  /** Injectable for tests; defaults to the live snapshot builder. */
  loadSnapshot?: () => Promise<Snapshot>;
  outcomeFile?: string;
  /** Classification cache file; defaults to ~/.switchyard/classifier-cache.json */
  cacheFile?: string;
  /** Classifier latency file; defaults to ~/.switchyard/classifier-latency.json */
  latencyFile?: string;
  /** Failed-classifier file; defaults to ~/.switchyard/classifier-failures.json */
  failureFile?: string;
  /**
   * Pin the classifier model by id. Leave unset to let price, benchmark and
   * measured latency decide; set it when you have a model you trust and do not
   * want selection moving away from it.
   */
  classifierModel?: string;
  /** OpenRouter Decisions model that classifies tasks; also SWITCHYARD_DECISION_MODEL. */
  decisionModel?: string;
  /** Tell the user what was chosen. Off in tests. */
  quiet?: boolean;
  /**
   * When to spend a classification call. Default "always" (measured 8/10 vs
   * 5/10 for keywords). Use "uncertain" to save the round trip, or "never" for
   * offline or private use where no objective should leave the machine.
   * SWITCHYARD_ESCALATION sets it for installs that cannot pass options.
   */
  escalation?: "always" | "uncertain" | "never";
  /**
   * Word-overlap above which the previous task's classification is reused for
   * this turn. Below the threshold the classifier runs again — one cheap, cached
   * call that decides which rung (and thus which price band) the turn routes to.
   * The default is deliberately strict: reusing a rung across dissimilar turns
   * is how a rename inherits "moderate" from the refactor before it and keeps
   * riding the same model. Set it lower to trade a little latency for accuracy.
   */
  reuseSimilarity?: number;
  /** Include compact codebase context in classification. Default "auto"; also SWITCHYARD_PROJECT_CONTEXT. */
  projectContext?: "auto" | "none";
  /** Refresh catalog and Codex capacity during long-running sessions. Default 10 minutes. */
  snapshotFreshnessMs?: number;
  /** Injectable clock for deterministic freshness tests. */
  now?: () => number;
  /** Route every turn, or only turns started through `switchyard/auto`. */
  routingScope?: "global" | "selected-model";
  /** What to do when core marks a route complex, high-risk, or ambiguous. Default: notify. */
  admissionPolicy?: "escalate" | "notify" | "ignore";
  /** Supply constraints Pi/OMP cannot infer, such as risk or a per-turn cost ceiling. */
  buildTaskSpec?: (
    event: PiBeforeAgentStartEventLike,
    ctx: PiContextLike,
  ) =>
    | Partial<Omit<TaskSpec, "objective" | "projectContext" | "projectScope">>
    | Promise<Partial<Omit<TaskSpec, "objective" | "projectContext" | "projectScope">>>;
}

/**
 * Classification reuse threshold. 0.3 was too permissive: coding turns share
 * enough function words to clear it by accident, so a moderate refactor's rung
 * stuck onto the next rename and the router kept sitting on the same model.
 * 0.6 still recognizes "still working on the same thing" without stretching it.
 */
export const DEFAULT_REUSE_SIMILARITY = 0.6;
export const DEFAULT_SNAPSHOT_FRESHNESS_MS = 10 * 60 * 1000;

/** Providers keep a prompt cached for about five minutes after its last use. */
const PROMPT_CACHE_MS = 5 * 60 * 1000;

interface PendingRun {
  runId: string;
  modelId: string;
  kind: string;
  complexity: string;
  effort: string;
  classifier?: string;
  projectScope?: string;
}

/**
 * Switchyard as a Pi extension.
 *
 * It does not become the coding agent. Pi keeps its permissions, tools, MCP,
 * sessions and authentication; this only answers "which model should take this
 * turn, and how hard should it think", then records what happened so the next
 * turn routes on evidence instead of on prices alone.
 */
export function createExtension(opts: AdapterOptions = {}) {
  return (pi: PiApiLike): void => {
    let snapshotPromise: Promise<Snapshot> | undefined;
    let snapshotLoadedAt = 0;
    let availableCache: PiModelLike[] = [];
    let pending: PendingRun | undefined;
    // How a run stood when the host paused it; it may still continue.
    let pausedStatus: OutcomeStatus | undefined;
    let warm: { modelId: string; at: number } | undefined;
    /** Catalog id per host selector ("provider/id"), from the last route. */
    let catalogIds = new Map<string, string>();
    let lastRun: PendingRun | undefined;
    let lastMarkedStatus: OutcomeStatus | undefined;
    let selectedRoutingActive = false;
    let applyingDecision = false;
    let selectedAutoModel: PiModelLike | undefined;
    let lastTarget: PiModelLike | undefined;
    // What stands in for `switchyard/auto` until agent_end puts it back.
    let standIn: PiModelLike | undefined;
    let agentRunning = false;
    let latestEvent: PiBeforeAgentStartEventLike | undefined;
    let latestContext: PiContextLike | undefined;
    // Most sessions spend many turns on one task. Classifying the same task
    // again every turn is the latency users actually feel, so the rung is
    // reused while the objective is still recognisably the same task.
    let lastObjective: string | undefined;
    let lastClassification: Classification | undefined;
    let lastClassificationAt: number | undefined;
    let lastProjectContext: string | undefined;
    let lastExplicitKind: TaskSpec["kind"];
    let lastExplicitComplexity: TaskSpec["complexity"];
    let classifier: Classifier | undefined;
    let chatFallback: Promise<Classifier> | undefined;
    let chatFallbackSnapshot: Snapshot | undefined;
    let cacheWritePromise: Promise<void> = Promise.resolve();
    const projectContextPromises = new Map<string, Promise<string>>();
    const now = opts.now ?? Date.now;
    const freshnessMs = opts.snapshotFreshnessMs ?? DEFAULT_SNAPSHOT_FRESHNESS_MS;
    const escalation = opts.escalation ?? escalationFromEnv() ?? "always";
    const projectContextMode =
      opts.projectContext ??
      (process.env.SWITCHYARD_PROJECT_CONTEXT?.trim().toLowerCase() === "none" ? "none" : "auto");
    const routingScope =
      opts.routingScope ??
      (process.env.SWITCHYARD_ROUTING_SCOPE === "selected-model" ? "selected-model" : "global");

    if (routingScope === "selected-model") {
      pi.registerProvider?.("switchyard", {
        // `switchyard/auto` is a control model. before_agent_start replaces it
        // with the routed target before a provider request is made.
        baseUrl: "http://127.0.0.1:8787/v1",
        apiKey: "switchyard-control-model",
        api: "openai-completions",
        models: [
          {
            id: "auto",
            name: "Switchyard Auto",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 1_000_000,
            maxTokens: 100_000,
          },
        ],
      });
    }

    pi.registerCommand?.("switchyard-clear-cache", {
      description: "Clear cached Switchyard task classifications",
      handler: async (_args, ctx) => {
        try {
          // Let an in-flight cache write finish before deleting the file, or it
          // could recreate the cache immediately after this command returns.
          await cacheWritePromise.catch(() => undefined);
          await clearClassificationCache(opts.cacheFile);
          classifier = undefined;
          chatFallbackSnapshot = undefined;
          lastObjective = undefined;
          lastClassification = undefined;
          lastClassificationAt = undefined;
          lastProjectContext = undefined;
          lastExplicitKind = undefined;
          lastExplicitComplexity = undefined;
          projectContextPromises.clear();
          ctx.ui?.notify?.("Switchyard classification cache cleared.", "info");
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui?.notify?.(`Could not clear Switchyard classification cache: ${message}`, "error");
        }
      },
    });

    const registerOutcomeCommand = (
      name: string,
      description: string,
      status: Extract<OutcomeStatus, "verified_success" | "failed">,
    ) => {
      pi.registerCommand?.(name, {
        description,
        handler: async (_args, ctx) => {
          if (!lastRun) {
            ctx.ui?.notify?.("Switchyard has no completed run to mark.", "error");
            return;
          }
          if (lastMarkedStatus === status) {
            ctx.ui?.notify?.("That Switchyard outcome is already recorded.", "info");
            return;
          }
          await appendOutcome(
            { ...lastRun, status, at: now() },
            opts.outcomeFile ?? outcomesPath(),
          );
          lastMarkedStatus = status;
          ctx.ui?.notify?.(
            status === "verified_success"
              ? "Switchyard recorded the last run as verified successful."
              : "Switchyard recorded the last run as failed.",
            "info",
          );
        },
      });
    };

    registerOutcomeCommand(
      "switchyard-mark-success",
      "Mark the last Switchyard run as verified successful",
      "verified_success",
    );
    registerOutcomeCommand(
      "switchyard-mark-failure",
      "Mark the last Switchyard run as failed",
      "failed",
    );

    /**
     * The classifier escalates to a cheap model only when the deterministic
     * answer is uncertain, so most turns cost nothing extra. It borrows Pi's
     * credentials rather than introducing an API key of its own.
     */
    const getClassifier = (ctx: PiContextLike, snap: Snapshot): Classifier => {
      // The chat fallback follows the catalog; the decision cache outlives it.
      if (chatFallbackSnapshot !== snap) {
        chatFallbackSnapshot = snap;
        chatFallback = (async () => {
          await cacheWritePromise.catch(() => undefined);
          const candidates = snap.models.filter(
            (m) => m.pricing.kind === "api" || m.pricing.kind === "local",
          );
          const latencies = await loadLatencies(opts.latencyFile);
          const failed = await loadFailures(opts.failureFile);
          // Below ~0.5 the models guess rather than follow the schema, and the
          // rung they pick is what every other decision hangs on.
          const picked = pickCheapestClassifier(candidates, {
            ...defaultClassifierFloors,
            minCapabilityScore: 0.5,
            // Nearly everything capable is a reasoning model now; the call
            // itself switches reasoning off rather than excluding them.
            allowReasoning: true,
            latencyMs: (m) => latencies[m.id],
            avoid: (m) => failed[m.id] !== undefined,
          });
          // An explicitly pinned model wins over price and latency.
          const pinned = opts.classifierModel
            ? candidates.find((m) => m.id === opts.classifierModel)
            : undefined;
          const chosen = pinned ?? picked;
          let fallbackClassifier: Classifier = new KeywordClassifier();
          if (chosen) {
            const backups = rankClassifierCandidates(
              candidates,
              {
                ...defaultClassifierFloors,
                minCapabilityScore: 0.5,
                allowReasoning: true,
                latencyMs: (m) => latencies[m.id],
                avoid: (m) => failed[m.id] !== undefined,
              },
              // Five model candidates before a degraded keyword answer: a dead
              // catalog entry must cost one round trip, not give up the rung.
              5,
            ).filter((model) => model.id !== chosen.id).slice(0, 4);

            const cache = new Map(Object.entries(await loadCache(opts.cacheFile)));
            const diskCache = {
              get: (task: TaskSpec) => cache.get(diskCacheKey(task)),
              set: (task: TaskSpec, value: Classification) => {
                cache.set(diskCacheKey(task), value);
                const snapshot = Object.fromEntries(cache);
                cacheWritePromise = cacheWritePromise
                  .catch(() => undefined)
                  .then(() => saveCache(snapshot, opts.cacheFile));
              },
            };

            fallbackClassifier = new ModelClassifier({
              models: candidates,
              cache: diskCache as never,
              complete: timedCompletion(
                ctx,
                chosen,
                opts.latencyFile,
                pinned ? [] : backups,
                opts.failureFile,
              ),
              modelId: chosen.id,
              // The outer decision classifier owns the user's escalation
              // policy. Reaching this layer means Jev already needs fallback.
              escalation: "always",
              minSavingsFactor: 0,
            });
          }

          return fallbackClassifier;
        })();
      }
      classifier ??= new DecisionClassifier({
        model: opts.decisionModel ?? defaultDecisionModel(),
        decide: createOpenRouterDecision({
          resolveAuth: () => resolvePiOpenRouterAuth(ctx),
        }),
        fallback: { classify: async (task) => (await chatFallback!).classify(task) },
        escalation,
        now,
      });
      return classifier;
    };

    const load = (): Promise<Snapshot> => {
      if (!snapshotPromise || now() - snapshotLoadedAt >= freshnessMs) {
        snapshotLoadedAt = now();
        snapshotPromise = (opts.loadSnapshot
          ? opts.loadSnapshot()
          : import("@vepando/switchyard-catalog").then((m) => m.buildSnapshot()))
          .catch((error) => {
            snapshotPromise = undefined;
            snapshotLoadedAt = 0;
            throw error;
          });
      }
      return snapshotPromise;
    };

    const routeTurn = async (event: PiBeforeAgentStartEventLike, ctx: PiContextLike) => {
      if (routingScope === "selected-model") {
        if (isSwitchyardAuto(ctx.model)) {
          selectedRoutingActive = true;
          selectedAutoModel = ctx.model;
        } else if (ctx.model && !agentRunning && !sameModel(ctx.model, standIn)) {
          // OMP has no model_select event, so a manual switch away shows up here.
          selectedRoutingActive = false;
        }
        if (!selectedRoutingActive) return;
      }
      const routed = await applyRoute(event, ctx);
      if (!routed && selectedRoutingActive) await leaveControlModel(ctx);
    };

    /**
     * `switchyard/auto` cannot answer a request, so a turn we could not route
     * still needs a real model: the last one we chose, else any Pi can run.
     */
    const leaveControlModel = async (ctx: PiContextLike) => {
      const candidates = [
        ...(lastTarget ? [lastTarget] : []),
        ...(ctx.modelRegistry?.getAvailable?.() ?? []),
      ].filter((m) => m.provider !== "switchyard");
      for (const model of candidates) {
        if (!(await setModel(model))) continue;
        if (model !== lastTarget) {
          ctx.ui?.notify?.(`switchyard could not route this turn; using ${model.id}`, "warning");
        }
        return;
      }
      ctx.ui?.notify?.("switchyard could not route this turn and found no model to run it", "error");
    };

    const finishRun = async (status: OutcomeStatus) => {
      const run = pending;
      pending = undefined;
      pausedStatus = undefined;
      if (!run) return;
      lastRun = run;
      lastMarkedStatus = undefined;
      await appendOutcome({ ...run, status, at: now() }, opts.outcomeFile ?? outcomesPath());
    };

    const setModel = async (model: PiModelLike): Promise<boolean> => {
      try {
        applyingDecision = true;
        const changed = await pi.setModel(model);
        if (changed) standIn = isSwitchyardAuto(model) ? undefined : model;
        return changed;
      } catch {
        return false;
      } finally {
        applyingDecision = false;
      }
    };

    /** Returns whether a routed model is now active. */
    const applyRoute = async (
      event: PiBeforeAgentStartEventLike,
      ctx: PiContextLike,
    ): Promise<boolean> => {
      const objective = event?.prompt?.trim();
      // "ok" or "y" continues whatever is running; it is not a task to classify.
      if (!objective || objective.length < 3) return false;

      let projectContext = "";
      const cwd = event.systemPromptOptions?.cwd ?? ctx.cwd ?? process.cwd();
      if (projectContextMode !== "none") {
        const loadedContextFiles = event.systemPromptOptions?.contextFiles ?? [];
        const contextFilesKey = loadedContextFiles
          .map((file) => `${file.path ?? ""}:${file.content ?? ""}`)
          .join("\u0000");
        const projectContextKey = `${cwd}\u0000${contextFilesKey}`;
        let projectContextPromise = projectContextPromises.get(projectContextKey);
        if (!projectContextPromise) {
          projectContextPromise = buildProjectContext(cwd, loadedContextFiles);
          projectContextPromises.set(projectContextKey, projectContextPromise);
        }
        projectContext = await projectContextPromise.catch(() => "");
      }

      let snapshot: Snapshot;
      try {
        snapshot = await load();
      } catch {
        return false; // No catalog, no opinion: leave Pi's model alone.
      }

      availableCache = ctx.modelRegistry?.getAvailable?.() ?? [];
      const routable: ModelCapabilities[] = [];
      catalogIds = new Map();
      const piModelByModelId = new Map<string, PiModelLike>();
      for (const m of snapshot.models) {
        const found = matchPiModel(m, availableCache);
        if (found) {
          routable.push(m);
          piModelByModelId.set(m.id, found);
          catalogIds.set(selectorOf(found), m.id);
        }
      }
      if (routable.length === 0) return false;

      const hostContextTokens = ctx.getContextUsage?.().tokens ?? undefined;
      const hostTools = event.systemPromptOptions?.selectedTools ?? pi.getActiveTools?.();
      const supplied = await Promise.resolve(opts.buildTaskSpec?.(event, ctx)).catch(() => ({}));
      const task: TaskSpec = {
        ...(hostContextTokens === undefined ? {} : { contextTokens: hostContextTokens }),
        ...(hostTools?.length ? { requiredTools: hostTools } : {}),
        ...(event.images?.length ? { requiresImageInput: true } : {}),
        ...(warm && now() - warm.at < PROMPT_CACHE_MS ? { warmModelId: warm.modelId } : {}),
        ...supplied,
        objective,
        projectContext: projectContext || undefined,
        projectScope: projectScopeFor(cwd),
      };

      let classification: Classification;
      const threshold = opts.reuseSimilarity ?? DEFAULT_REUSE_SIMILARITY;
      const reuse =
        lastClassification &&
        lastObjective &&
        lastClassificationAt !== undefined &&
        now() - lastClassificationAt < DEFAULT_DECISION_CACHE_TTL_MS &&
        lastProjectContext === projectContext &&
        lastExplicitKind === task.kind &&
        lastExplicitComplexity === task.complexity &&
        taskSimilarity(lastObjective, objective) >= threshold;
      if (reuse && lastClassification) {
        classification = { ...lastClassification };
      } else {
        classification = await getClassifier(ctx, snapshot).classify(task);
        // A provider/auth/HTTP failure degrades to the local classifier. That
        // keeps this turn working, but it must not become a reusable session
        // result; the persistent classifier cache already follows this rule.
        if (!classification.degraded) {
          lastObjective = objective;
          lastClassification = classification;
          lastClassificationAt = now();
          lastProjectContext = projectContext;
          lastExplicitKind = task.kind;
          lastExplicitComplexity = task.complexity;
        } else {
          lastObjective = undefined;
          lastClassification = undefined;
          lastClassificationAt = undefined;
          lastProjectContext = undefined;
          lastExplicitKind = undefined;
          lastExplicitComplexity = undefined;
        }
      }
      const outcomes = await readOutcomes(opts.outcomeFile);
      const signals: Record<string, RoutingSignal> = {
        ...signalsFromCatalog(snapshot.models),
        ...signalsFromOutcomes(outcomes, { now: now() }),
      };

      const decision = routeSafely(
        task,
        routable,
        classification,
        snapshot,
        {
          signals,
          failureCostByRisk: opts.failureCostByRisk,
          preferPaidCapacityFactor: opts.preferPaidCapacityFactor,
        },
        opts.admissionPolicy ?? "notify",
      );
      if (!decision) return false;

      const target = piModelByModelId.get(decision.modelId);
      if (!target) return false;

      if (pending && pausedStatus) await finishRun(pausedStatus);
      pausedStatus = undefined;
      pending = {
        runId: randomUUID(),
        modelId: decision.modelId,
        kind: decision.kind,
        complexity: decision.complexity,
        effort: decision.effort,
        classifier:
          classification.degraded
            ? `${classification.source}:degraded`
            : reuse
              ? `${classification.source}:reused`
              : classification.source,
        projectScope: task.projectScope,
      };

      if (!(await setModel(target))) {
        pending = undefined;
        return false;
      }
      // After the model: hosts clamp the level to what the active model supports.
      try {
        await pi.setThinkingLevel(decision.effort);
      } catch {
        // The routed model still runs, at the host's own level.
      }
      lastTarget = target;

      if (!opts.quiet) {
        ctx.ui?.notify?.(
          `switchyard → ${decision.modelId} (${decision.complexity}, effort ${decision.effort}${
            decision.price === undefined ? "" : `, $${decision.price.toFixed(3)}/M`
          }${decision.admissionAction ? `, ${decision.admissionAction}` : ""})`,
          "info",
        );
      }
      return true;
    };

    pi.on("before_agent_start", async (event: PiBeforeAgentStartEventLike, ctx: PiContextLike) => {
      if (event?.reason === "revive") return;
      latestEvent = event;
      latestContext = ctx;
      // OMP also fires this for a message sent during a run. Switching then would
      // change models halfway through the work and lose the run's outcome.
      if (agentRunning && !isSwitchyardAuto(ctx.model)) return;
      await routeTurn(event, ctx);
    });

    // OMP only: a retry moved the run to another model, so its result is not ours to
    // hold against, or credit to, the one we chose.
    pi.on("retry_fallback_applied", (event: { to?: string }) => {
      const to = event?.to ?? "";
      const model = availableCache.find((m) => matchesSelector(to, m));
      if (model && standIn) standIn = model;
      const modelId = model && catalogIds.get(selectorOf(model));
      pending = pending && modelId ? { ...pending, modelId } : undefined;
    });

    // A different or rewritten conversation is not in anyone's prompt cache.
    for (const event of ["session_start", "session_switch", "session_compact"]) {
      pi.on(event, () => {
        warm = undefined;
      });
    }

    if (routingScope === "selected-model") {
      // OMP only. A subagent without a model of its own inherits what stands in for
      // `switchyard/auto` right now; give it the control model so its own task is routed.
      pi.on("before_subagent_spawn", (event: { patterns?: string[]; modelRole?: string }) => {
        const patterns = event?.patterns ?? [];
        const inherits =
          selectedRoutingActive &&
          standIn !== undefined &&
          !event?.modelRole &&
          patterns.length === 1 &&
          matchesSelector(patterns[0]!, standIn);
        if (!inherits) return undefined;
        return { model: ["switchyard/auto", ...patterns], note: "routed by Switchyard" };
      });
    }

    pi.on("agent_start", () => {
      agentRunning = true;
    });

    pi.on("model_select", async (event: { model?: PiModelLike }) => {
      if (routingScope !== "selected-model" || applyingDecision) return;
      selectedRoutingActive = isSwitchyardAuto(event.model);
      selectedAutoModel = selectedRoutingActive ? event.model : undefined;
      // Pi only: OMP has no such event. A switch to auto during a run is routed
      // immediately so the control model is never sent upstream.
      if (selectedRoutingActive && agentRunning && latestEvent && latestContext) {
        await routeTurn(latestEvent, latestContext);
      }
    });

    pi.on("agent_end", async (event: { messages?: unknown[]; willContinue?: boolean }) => {
      agentRunning = false;
      const status = judgeRunStatus(event?.messages ?? []);
      if (pending) warm = { modelId: pending.modelId, at: now() };
      // OMP only: a retry or background work resumes this run without another
      // before_agent_start, so the routed model has to stay.
      if (event?.willContinue) {
        pausedStatus = status;
        return;
      }
      await finishRun(status);

      // Also after a turn we could not route, or routing would stay off.
      if (routingScope === "selected-model" && selectedRoutingActive && selectedAutoModel) {
        await setModel(selectedAutoModel);
      }
    });
  };
}

function sameModel(a: PiModelLike, b: PiModelLike | undefined): boolean {
  return a.provider === b?.provider && a.id === b.id;
}

function selectorOf(model: PiModelLike): string {
  return `${model.provider}/${model.id}`;
}

/** OMP selectors are `provider/id[@upstream][:level]`, and ids can contain `:` too. */
function matchesSelector(selector: string, model: PiModelLike): boolean {
  const base = selectorOf(model);
  if (!selector.startsWith(base)) return false;
  return /^(@[^:]+)?(:(off|auto|minimal|low|medium|high|xhigh|max))?$/.test(selector.slice(base.length));
}

function isSwitchyardAuto(model: PiModelLike | undefined): boolean {
  return model?.provider === "switchyard" && model.id === "auto";
}

/** Stable local scope without writing the user's project path to telemetry. */
export function projectScopeFor(cwd: string): string {
  return createHash("sha256").update(cwd).digest("hex").slice(0, 16);
}

/**
 * Word-overlap between two objectives. Cheap, local, and good enough to tell
 * "still working on the same thing" from "moved on to something else".
 */
export function taskSimilarity(a: string, b: string): number {
  const words = (value: string) =>
    new Set(
      value
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 3),
    );
  const left = words(a);
  const right = words(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}

function routeSafely(
  task: TaskSpec,
  routable: ModelCapabilities[],
  classification: Classification,
  snapshot: Snapshot,
  options: RouteOptions,
  admissionPolicy: "escalate" | "notify" | "ignore",
) {
  try {
    const decision = route(
      task,
      routable,
      classification,
      { ...options, capacity: snapshot.capacity },
    );
    if (!decision.model) return undefined;
    let selected = decision.model;
    let admissionAction: string | undefined;
    if (decision.admissionRequired && admissionPolicy === "escalate") {
      const selectedCapability = selected.capabilityScore ?? 0;
      const stronger = decision.ranked
        .filter((candidate) => (candidate.model.capabilityScore ?? 0) > selectedCapability)
        .sort(
          (a, b) =>
            (a.model.capabilityScore ?? Number.POSITIVE_INFINITY) -
            (b.model.capabilityScore ?? Number.POSITIVE_INFINITY),
        )[0]?.model;
      if (stronger) {
        selected = stronger;
        admissionAction = `admission escalated from ${decision.model.id}`;
      } else {
        admissionAction = "admission required; no stronger runnable model";
      }
    } else if (decision.admissionRequired && admissionPolicy === "notify") {
      admissionAction = "admission required";
    }
    const price = effectiveInputPer1M(selected, snapshot.capacity[selected.id]);
    return {
      modelId: selected.id,
      kind: decision.kind,
      complexity: decision.complexity,
      effort: decision.effort,
      price: price.known ? price.value : undefined,
      admissionRequired: decision.admissionRequired,
      admissionAction,
      reason: decision.reason,
    };
  } catch {
    return undefined;
  }
}

/** Wraps the completion to record latency, so slow classifiers get replaced. */
function timedCompletion(
  ctx: PiContextLike,
  primary: ModelCapabilities,
  latencyFile?: string,
  backups: ModelCapabilities[] = [],
  failureFile?: string,
): CompletionFn {
  return (req) =>
    firstAnswer([primary, ...backups], async (model, timeoutMs) => {
      const started = Date.now();
      try {
        const res = await createPiCompletion(ctx, { timeoutMs })({ ...req, model });
        void recordLatency(model.id, Date.now() - started, latencyFile);
        return res;
      } catch (err) {
        if (!(err instanceof ClassifierHttpError && err.isAccountProblem)) {
          void recordLatency(model.id, Date.now() - started, latencyFile);
          void recordFailure(model.id, failureFile);
        }
        throw err;
      }
    });
}

export default createExtension();
