# ADR-0005: Ship no hook that only one coding agent runs

Category: Tooling.

## Status

Accepted 2026-12-01.

## Context

- F1: On 2026-12-01, goal 4 in `AGENTS.md` named Claude Code and Antigravity as coding agents the flow works in, and said the flow relies on no particular one.
- F2: On 2026-12-01, Antigravity (`agy` 1.5.13) read plugin hooks only from a `hooks.json` at the plugin root, and its `Stop` hook could only let a session end or send the agent back to work; it had no way to show the person a message.
- F3: On 2026-12-01, Claude Code's `Stop` hook could show the person a message without blocking.

## Decision

While F1 holds, magnum-opus ships no hook whose behaviour only one coding agent gives. A rule that needs an agent's own event, such as a session ending, goes in the skill that acts on it, or in a git hook when git's own events can decide it. While F2 and F3 hold, the warning for a session that ends with uncommitted work on a plan branch is a step of the build step's skill, not a `Stop` hook.

## Consequences

Every coding agent that loads skills gets the same flow. A person who ends a session outside the build step gets no warning. Turned down: a Claude Code `Stop` hook declared where Antigravity never looks, which passes the checks but leaves Antigravity users without the warning, and an Antigravity `Stop` hook that sends the agent back to work, which blocks the stop.

## Guard

`scripts/check` runs `agy plugin validate`, which fails on a `hooks/hooks.json` with no root `hooks.json`, and `scripts/eval.test.ts` proves the eval runner refuses such a plugin on `agy`.
