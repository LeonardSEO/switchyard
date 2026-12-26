# Changelog

Notable changes to Switchyard are documented here.

## 0.4.3 - 2026-12-26

### Fixed

- Route `moderate` and harder tasks again. OpenRouter stopped publishing the coding index, which left those levels without a model; capability now comes from the coding agent and engineering indexes.
- Score capability relative to the top of the benchmark, so a rescaled benchmark no longer empties a level.
- Make the OMP marketplace install work. It copied a folder without the built extension; it now installs the published npm package.
- Follow OMP's current extension contract: stop routing when the user leaves `switchyard/auto`, require tool calling when tools are active, ignore revived subagents, set the effort after the model, and judge only the last run.
- Keep the routed model when the user steers a running OMP turn, and while OMP pauses a run for a retry or background work. The control model `switchyard/auto` came back too early and could not answer.
- Credit a run to the model OMP fell back to after an error, and judge a run by its last answer instead of an error the host already retried.
- Never route a request with images to a model that declares no image input.
- Match the provider that was priced, never bill subscription work to an API provider, and never leave `switchyard/auto` active on a turn that cannot be routed ([#9](https://github.com/LeonardSEO/switchyard/issues/9)).
- Run Codex Astra under its real model name, pass the reasoning effort to Codex, treat a failed or empty Codex response as a failure, and read the tightest quota window.
- Stop aborted runs and account errors from lowering a model's score.
- Add timeouts to catalog, usage, and decision requests, and keep a downloaded catalog when its cache cannot be written.

### Added

- With `selected-model` routing in OMP, a subagent that inherits its model gets a route for its own task. Agents with their own model or role keep it.
- Count the prompt cache: staying on a recently used model costs its cache price, switching costs the full input price.
- `decisionModel` / `SWITCHYARD_DECISION_MODEL` to choose another OpenRouter decision model, and `--model` in the classifier evaluation.
- `SWITCHYARD_ESCALATION` for Pi and OMP, and `SWITCHYARD_PROJECT_CONTEXT`.
- `npm run check:live`, plus a daily workflow, to check every level against the live catalog.

### Security

- The gateway refuses requests from web pages and foreign host names, and limits the request body to 64 MiB. Tunnels must rewrite the `Host` header.
- Classification cache keys are hashed; plain-text prompts from older versions are erased.

## 0.4.2 - 2026-09-21

### Fixed

- Use OpenRouter's `~typesafe/jev-latest` moving alias so Jev is called instead of immediately falling back to the chat classifier.

## 0.4.1 - 2026-09-20

### Fixed

- Preserve the executable mode of the `switchyard-gateway` binary so npm keeps the CLI mapping during publication.

## 0.4.0 - 2026-09-20

### Added

- Use `~typesafe/jev-latest` through OpenRouter Decisions as the primary remote task classifier in Pi, OMP, OpenCode, and the standalone gateway.
- Add deterministic Jev, chat, and keyword classifier evaluation backends with a balanced 24-case English held-out corpus.
- Support compatible Decisions endpoints through `SWITCHYARD_DECISIONS_BASE_URL`.

### Changed

- Fall back from Jev to the existing chat classifier and then to local keyword classification.
- Cache accepted Jev decisions for six hours and bypass repeated upstream failures during a one-minute cooldown.
- Keep `classifierModel` as an override for the fallback chat classifier.

### Fixed

- Preserve explicit task kind and complexity constraints through classification fallbacks and same-session reuse.
- Exclude models explicitly marked as lacking text output from execution routing.
- Avoid writing raw classifier response bodies to debug logs.

## 0.3.6 - 2026-09-16

### Fixed

- Use every boundary in the six-level complexity ladder when deciding whether keyword classification is uncertain.
- Preserve the core admission decision in Pi/OMP and expose an explicit notify, escalate, or ignore policy.
- Pass live context size and selected tools from Pi/OMP into core routing, with a callback for operator-supplied risk and cost constraints.
- Prevent sparse or stale outcome history from overriding benchmark priors through sample-aware smoothing and recency weighting.

### Added

- Learn at model, task-kind, complexity, and privacy-safe project scopes, with broader fallback while a specific bucket is sparse.

## 0.3.5 - 2026-09-15

### Fixed

- Keep benchmark priors distinct from measured zero-percent success history.
- Refresh Pi/OMP catalog and Codex-capacity snapshots every ten minutes.
- Learn model quality only from explicit failures and verified outcomes.

### Added

- Add opt-in Pi/OMP routing through `switchyard/auto` with `routingScope: "selected-model"`.
- Add commands to mark the last routed run as verified successful or failed.

## 0.3.4 - 2026-09-15

### Fixed

- Reuse the OpenRouter API credential saved by OpenCode when `OPENROUTER_API_KEY` is not explicitly set.
- Keep an explicit `OPENROUTER_API_KEY` as the highest-priority credential source.

## 0.3.3 - 2026-09-15

### Added

- Add native Oh My Pi plugin discovery alongside the existing Pi extension manifest.
- Document OMP installation and clarify how Switchyard model routing complements OMP's built-in automatic reasoning-effort selection.

## 0.3.2 - 2026-09-14

### Added

- Make Pi task classification codebase-aware with a compact repository profile built from project structure, safe manifest metadata, and Pi-loaded context files.
- Keep classification cache entries isolated per project profile and fall back cleanly when `AGENTS.md`, `CLAUDE.md`, or a known manifest is absent.

## 0.3.1 - 2026-09-14

### Fixed

- Register the OpenCode provider automatically when the plugin loads.
- Close a plugin-owned local gateway when OpenCode disposes the plugin.

### Changed

- Install the OpenCode integration with one `opencode plugin @vepando/switchyard` command; manual provider configuration is no longer required.

## 0.3.0 - 2026-09-14

### Added

- One self-contained `@vepando/switchyard` package for Pi, OpenCode, and the OpenAI-compatible gateway.
- Trusted npm publishing workflow with tag/version validation and provenance.
- Regression coverage for Codex fallback, explain mode, streaming, model matching, run outcomes, and zero-percent success signals.

### Fixed

- Preserve system and developer instructions on supported Codex text requests; keep tools, multimodal messages, and unsupported request controls on the API execution path.
- Reroute to a valid API candidate when Codex execution fails.
- Prevent explain requests from executing a provider.
- Emit valid delta-based chat-completion chunks for subscription streaming.
- Treat a measured zero-percent success rate as evidence instead of falling back to a benchmark.
- Match real Pi Codex model identifiers and avoid recording runs without an assistant response as successful.
- Honor `npm run catalog -- --force` and include repository scripts in type checking.

### Changed

- Internal workspaces are private implementation modules and are no longer published separately.
- GitHub and npm documentation now describe the live model pool, all six routing levels, privacy boundaries, and early-stage limitations.
