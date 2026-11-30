# ADR-0004: Run plugin evals in TypeScript on harness-neutral cases

Category: Tooling.

## Status

Accepted 2026-11-30.

## Context

- F1: On 2026-11-30, relying on `claude plugin eval` required `claude` on `PATH` and coupled eval cases under `plugins/*/evals/` to Claude-specific `case.yaml` v1.1 metadata, `allowed_tools` / `disallowed_tools`, `type: tool_used` / `tool:` graders, and `/plugin:skill` prompt prefixes.
- F2: On 2026-11-30, Antigravity (`agy` 1.5.13) loaded a working-tree plugin only when copied into `.agents/plugins/<plugin>/` (ignoring symlinks and `.agents/plugins.json`), reported expanded skills in `stream-json` `init.expanded_commands`, mounted `.git` read-only under `--sandbox` unless invoked with `--mode accept-edits` and `enableTerminalSandbox: false` in `--settings`, returned schema-validated JSON verdicts via `--input-format stream-json --json-schema` inside `--sandbox --disable-slash-commands`, and executed workspace `PreToolUse` hooks declared under named keys in `.agents/hooks.json` when `trustedWorkspaces` included the run directory.
- F3: On 2026-11-30, `--ablation plugin` suppressed a globally installed plugin per workspace without mutating user config by combining `--disable-slash-commands` with a minimal shadow `.agents/plugins/<plugin>/.antigravity-plugin/plugin.json`, while plugins shipping Claude-only `hooks/hooks.json` without an Antigravity root `hooks.json` lacked hook parity on `agy`.
- F4: Running TypeScript scripts with `node:` built-ins through `plugins/magnum-opus/lib/run-ts` executes identically on Deno and Node without third-party dependencies (ADR-0002).

## Decision

While F1, F2, F3 and F4 hold:

1. Drop `claude plugin eval` and implement `scripts/eval` in TypeScript (`scripts/eval-lib/`) behind a `HarnessAdapter` interface shipping `agy` first, migrating all eval cases to harness-neutral schema v2 (`schema_version: "2"`, `skill`, `capabilities`, optional `disallowed_capabilities`, plain prompt text, and `type: capability_used` with `capability`).
2. Keep `AgyAdapter` details behind the adapter: staging `.agents/` into `.git/info/exclude`, enforcing `disallowed_capabilities` with a fail-closed workspace `PreToolUse` hook (`agy-deny-hook.ts`), checking skill activation in `stream-json`, isolating `--ablation plugin` inside the workspace without editing global config, refusing plugins that ship `hooks/hooks.json` without a root `hooks.json`, and killing detached process groups before removing temporary directories.
3. Put `type: llm` grading behind a `JudgeAdapter` interface supporting `--judge harness` (defaulting to `agy`'s fast model via stdin in an empty sandboxed scratch directory) and `--judge-cmd` / `MO_EVAL_JUDGE_CMD`, grading 3 bounded-concurrency votes (2-of-3 pass, fail closed on errors, malformed JSON, or missing `focus` files), and writing `evals/results/<timestamp>/aggregate-result.json`.

## Consequences

Eval cases stay portable across coding agents, adding another adapter is isolated to one `HarnessAdapter` file, and suites run on `agy` with no global config writes or `claude` binary on `PATH`. Turned down: keeping a `claude plugin eval` pass-through (incompatible with migrated schema v2 cases and doubles maintenance), keeping Claude-only keys in case files and translating them at runtime (leaks harness lock-in into case specs), and hardcoding a separate API key or local Ollama daemon instead of making `--judge-cmd` an optional adapter.

## Guard

`scripts/check` runs `scripts/eval.test.ts` (including exact-string schema v2 parsing across all 28 committed cases and tests for `AgyAdapter`, `JudgeAdapter`, 2-of-3 fail-closed voting, `--ablation plugin` global-config preservation, `agy-deny-hook.ts`, and unported-hook refusal) on both Deno and Node.
