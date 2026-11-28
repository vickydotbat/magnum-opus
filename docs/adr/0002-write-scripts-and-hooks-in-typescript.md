# ADR-0002: Write scripts and hooks in TypeScript

Category: Tooling.

## Status

Accepted 2026-11-27.

## Context

- F1: On 2026-11-27, Node 22.23 and Node 24.21 ran this repo's `.ts` scripts and `node:test` tests with no flag, by stripping their types.
- F2: On 2026-11-27, Deno 2.9.7 ran the same scripts and tests.
- F3: On 2026-11-27, goal 4 in `GOALS.md` named a JavaScript runtime, Deno or Node, as the plugin's one prerequisite.
- F4: On 2026-11-27, `claude plugin eval --help` said `--scaffold` runs each case's scaffold as bash.

## Decision

While F1, F2 and F3 hold, the plugin's hooks and the repo's scripts and tests are TypeScript that runs unchanged on Deno or Node. They use `node:` built-ins and only syntax Node can strip. A hook runs through `lib/run-ts --hook`, which exits 0 when no runtime can run it, and a script through `lib/run-ts`. A few files stay in POSIX sh, each because it must run before a runtime is known: the launcher, its own test, and the entry points `scripts/check`, `scripts/test`, `scripts/eval` and `scripts/hooks.test.sh`, which pick a runtime and run the checks or the script on it. The pre-push git hook that `lib/memory.ts` installs stays in sh too, since it runs from a clone's hooks folder with no plugin path, and a push guard must fail closed. While F4 holds, eval scaffolds stay bash.

## Consequences

A machine with neither runtime loses every hook without being blocked, and a script there exits 127 with an install line. The launcher needs a POSIX `sh`, so a Windows machine without one cannot run the hooks. Deno is needed only to develop the repo, for formatting, lint and type checks. No migration: the shell scripts this replaced were the repo's own, and no user called them. Turned down: POSIX sh, which needs no runtime but grows hard to trust, and compiled binaries, which need no runtime but add a large file per platform.

## Guard

`scripts/check`: `deno.json` fails the type check on syntax Node cannot strip, and `scripts/hooks.test.sh` fails on a hook that skips `lib/run-ts --hook`.
