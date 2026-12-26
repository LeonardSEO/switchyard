import { createHash } from "node:crypto";
import { ClassificationCache, type Classification, type TaskSpec } from "@vepando/switchyard-core";

/**
 * Small JSON stores under ~/.switchyard. Classification is on the critical path
 * of every turn, so its cache and its latency measurements must survive process
 * restarts; otherwise we pay the same two seconds again tomorrow.
 */

const MAX_CACHE_ENTRIES = 2_000;

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    const { readFile } = await import("node:fs/promises");
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  try {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value), "utf8");
  } catch {
    /* never break a turn for bookkeeping */
  }
}

let updates: Promise<unknown> = Promise.resolve();

/** Read-modify-write, one at a time, so back-to-back updates do not drop each other. */
function updateRecord(
  path: string,
  change: (all: Record<string, number>) => void,
): Promise<Record<string, number>> {
  const next = updates.then(async () => {
    const all = await readJson<Record<string, number>>(path, {});
    change(all);
    await writeJson(path, all);
    return all;
  });
  updates = next.catch(() => undefined);
  return next;
}

export const paths = (home = process.env.HOME ?? ".") => ({
  cache: `${home}/.switchyard/classifier-cache.json`,
  latency: `${home}/.switchyard/classifier-latency.json`,
  failures: `${home}/.switchyard/classifier-failures.json`,
});

/**
 * Models that failed recently (404, no endpoints, provider down). Skipped for a
 * day so a bad catalog entry cannot keep costing a round trip every turn.
 */
const FAILURE_TTL_MS = 24 * 60 * 60 * 1000;

export async function loadFailures(
  path = paths().failures,
  now = Date.now(),
): Promise<Record<string, number>> {
  const all = await readJson<Record<string, number>>(path, {});
  return Object.fromEntries(Object.entries(all).filter(([, at]) => now - at < FAILURE_TTL_MS));
}

export async function recordFailure(
  modelId: string,
  path = paths().failures,
): Promise<Record<string, number>> {
  return updateRecord(path, (all) => {
    all[modelId] = Date.now();
  });
}

/** Disk key for a task. Hashed, because the plain key contains the user's prompt. */
export function diskCacheKey(task: TaskSpec): string {
  return createHash("sha256").update(ClassificationCache.key(task)).digest("hex");
}

/** Loads the cache and erases entries from versions that stored prompts as keys. */
export async function loadCache(path = paths().cache): Promise<Record<string, Classification>> {
  const all = Object.entries(await readJson<Record<string, Classification>>(path, {}));
  const hashed = all.filter(([key]) => /^[0-9a-f]{64}$/.test(key));
  const cache = Object.fromEntries(hashed);
  if (hashed.length < all.length) await saveCache(cache, path);
  return cache;
}

export async function saveCache(
  cache: Record<string, Classification>,
  path = paths().cache,
): Promise<void> {
  const entries = Object.entries(cache).slice(-MAX_CACHE_ENTRIES);
  await writeJson(path, Object.fromEntries(entries));
}

/** Remove saved task classifications so matching tasks are classified again. */
export async function clearClassificationCache(path = paths().cache): Promise<void> {
  const { rm } = await import("node:fs/promises");
  await rm(path, { force: true });
}

/**
 * Latency per classifier model, as an exponential moving average. Selection
 * uses it so the router stops choosing a model that is cheap but slow.
 */
export async function loadLatencies(path = paths().latency): Promise<Record<string, number>> {
  return readJson<Record<string, number>>(path, {});
}

export async function recordLatency(
  modelId: string,
  latencyMs: number,
  path = paths().latency,
): Promise<Record<string, number>> {
  return updateRecord(path, (all) => {
    const previous = all[modelId];
    all[modelId] = previous === undefined ? latencyMs : previous * 0.7 + latencyMs * 0.3;
  });
}
