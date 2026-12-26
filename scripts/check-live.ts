/**
 * Does the router still work against today's OpenRouter catalog?
 *
 *   npm run check:live
 *
 * Unit tests use fixed fixtures, so they stay green when OpenRouter changes the
 * benchmarks our capability scores come from. This check does not.
 */
import { COMPLEXITIES, route } from "@vepando/switchyard-core";
import {
  indexLeaders,
  OpenRouterSource,
  type CachedCatalog,
} from "@vepando/switchyard-provider-openrouter";

let raw: CachedCatalog["models"] = [];
const memory = {
  read: async () => undefined,
  write: async (value: CachedCatalog) => void (raw = value.models),
};
const { models, note } = await new OpenRouterSource({ cache: memory }).list(true);
const problems: string[] = [];
if (models.length === 0) problems.push(`no catalog: ${note}`);

const measured = models.filter((m) => m.capabilityScore !== undefined).length;
console.log(`${models.length} models, ${measured} with a benchmark; leaders ${JSON.stringify(indexLeaders(raw))}`);
if (measured < 25) problems.push(`only ${measured} models have a benchmark: did OpenRouter rename its indexes?`);

const byId = new Map(raw.map((m) => [m.id, m.benchmarks?.artificial_analysis]));
for (const complexity of COMPLEXITIES) {
  const decision = route({ objective: "live check", requiredTools: ["bash"] }, models, {
    kind: "code-change",
    complexity,
    confidence: 1,
    source: "explicit",
  });
  const model = decision.model;
  const aa = model ? byId.get(model.id) : undefined;
  console.log(
    `${complexity.padEnd(9)} ${String(decision.ranked.length).padStart(4)} viable  ${model?.id ?? "NONE"}` +
      `  score ${model?.capabilityScore?.toFixed(3) ?? "unmeasured"}` +
      `  coding_agent ${aa?.coding_agent_index ?? "-"}  engineering ${aa?.engineering_index ?? "-"}`,
  );
  if (!model) problems.push(`no viable model for ${complexity}`);
}

for (const problem of problems) console.error(`FAIL ${problem}`);
process.exitCode = problems.length > 0 ? 1 : 0;
