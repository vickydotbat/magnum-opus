# ADR-0003: Sync harness manifests from one source

Category: Tooling.

## Status

Accepted 2026-11-28.

## Context

- F1: On 2026-11-28, Claude Code (`claude`) read `plugins/<plugin>/.claude-plugin/plugin.json` and Antigravity (`agy` 1.5.3) read `plugins/<plugin>/.antigravity-plugin/plugin.json`, sharing `name`, `description`, `author` and `license`, while Antigravity also declared its own `logo`.
- F2: On 2026-11-28, both harnesses installed and updated `plugins/magnum-opus` with no `version` field: Claude Code tracked the 12-character git commit hash, and Antigravity replaced the installed copy on reinstall.
- F3: On 2026-11-28, `agy plugin validate` read a root `plugin.json` ahead of `.antigravity-plugin/plugin.json`, ignored a root `manifest.json`, emitted no warning on `.claude-plugin/`, and emitted one marketplace-only warning (`no version:`) when `version` was omitted.

## Decision

While F1, F2 and F3 hold, each plugin's shared manifest fields live once in `plugins/<plugin>/manifest.json`, with no `version` field. `scripts/check` writes those shared fields into every `.<harness>-plugin/plugin.json` and `<harness>-plugin/plugin.json` inside the plugin folder, leaving each harness manifest's own fields untouched. Under `CI`, `scripts/check` checks without writing and fails when any committed harness manifest differs from what the sync would write. Where `agy` is installed, `scripts/check` runs `agy plugin validate --json` and fails on every error and every warning except `.claude-plugin/` warnings, the marketplace `no version:` warning, and the warning that Claude Code's `hooks/hooks.json` goes unloaded in a plugin that also has Antigravity's root `hooks.json`.

## Consequences

Adding a harness means adding its `<harness>-plugin/plugin.json` (even empty) and running `scripts/check`; no check script needs a list of harnesses or shared fields. Removing a key from `manifest.json` does not delete it from harness manifests automatically, because the sync preserves harness-only keys. Turned down: a hand-bumped `version` field (unneeded while both harnesses track commits without one), and a comparison-only test (which still leaves drift for a person to fix by hand).

## Guard

`scripts/check` runs `scripts/manifests.ts` (`--check` under `CI`), `scripts/antigravity-validate.ts`, and their tests in `scripts/manifests.test.ts` and `scripts/antigravity-validate.test.ts`.
