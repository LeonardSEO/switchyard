/**
 * Does the router still work against today's OpenRouter catalog?
 *
 *   npm run check:live
 *
 * Unit tests use fixed fixtures, so they stay green when OpenRouter changes the
 * benchmarks our thresholds are calibrated on. This check does not.
 */
import { COMPLEXITIES, route } from "@vepando/switchyard-core";
import { OpenRouterSource } from "@vepando/switchyard-provider-openrouter";

const noCache = { read: async () => undefined, write: async () => undefined };
const { models, note } = await new OpenRouterSource({ cache: noCache }).list(true);
const problems: string[] = [];
if (models.length === 0) problems.push(`no catalog: ${note}`);

const best = Math.max(0, ...models.map((m) => m.capabilityScore ?? 0));
console.log(`${models.length} models, best capability ${best.toFixed(2)}`);
if (best < 0.7 || best > 0.95) {
  problems.push(`best capability ${best.toFixed(2)} is outside 0.70-0.95: recalibrate CAPABILITY_INDEXES`);
}

for (const complexity of COMPLEXITIES) {
  const decision = route({ objective: "live check", requiredTools: ["bash"] }, models, {
    kind: "code-change",
    complexity,
    confidence: 1,
    source: "explicit",
  });
  console.log(`${complexity.padEnd(9)} ${String(decision.ranked.length).padStart(4)} viable  ${decision.model?.id ?? "NONE"}`);
  if (!decision.model) problems.push(`no viable model for ${complexity}`);
}

for (const problem of problems) console.error(`FAIL ${problem}`);
process.exitCode = problems.length > 0 ? 1 : 0;
