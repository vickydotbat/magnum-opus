# magnum-opus: agent guide

A Claude Code plugin marketplace. `plugins/magnum-opus` is where the build flow goes. Decisions live in `docs/adr/`.

## Goals

What magnum-opus is for. They sit in this file because every coding agent loads it. Weigh every change against these goals, and name the goal a change serves in its pull request. A change to a goal is a pull request of its own.

### The goals

1. Brevity: A person reads one screen per piece of work, the plan. Every other text meant for a person fits one screen too, the pull request body included.
2. Executable specification: Examples are the truth, and each one becomes a test. Prose explains, and holds no rules. When prose and an example disagree, the example is right.
3. Leave no trace: Working state dies at merge. Besides the code, a change leaves only its tests, its decision records and one commit message.
4. Portability: the flow works in any git repository and any project, in any environment, and in any coding agent that loads skills, Claude Code first, then others such as Antigravity. It assumes nothing about where it runs: any operating system, in or out of a sandbox, container or virtual machine, online or offline, with or without a desktop or a terminal. It needs no tracker, and no particular project language, package manager or forge. Its one prerequisite is a JavaScript runtime, Deno or Node, which runs its scripts and hooks.
5. Verify state, not words: Hooks and tests read the branch, the files and the exit code. None polices the order of the agent's work, and none guesses at its prose.
6. Locality: Each rule lives where it gets used, in the hook that enforces it, the skill that acts on it, or the reviewer that checks it. Another place points at it, never copies it.
7. Ubiquitous language: Commit messages, pull request bodies and docs use words every engineer already knows. Playful names stay inside the skills.
8. Independence: magnum-opus is not built around any repository, and no repository has to be built around it. It reads what a repo, tracker or doc says as a lead, and checks each claim against state before it acts on it. A repo may declare its preferences in its agent docs, such as how it lands changes or whether it wants AI use disclosed. With none declared, the flow runs on its defaults.
9. Out of the way: with the plugin installed, an agent can do any task without starting a skill or meeting a hook. A skill the agent starts on its own, and every word the plugin puts in the agent's context, stays only while an eval shows the agent does worse without it.

### Benchmark

Measure the finished work against the strictest maintainer you can name, such as one on the Linux kernel. By that project's own rules, the history, the commit messages and the pull request text are right, and each fact in them is true.

### Not goals

- A tracker, a spec folder or a status report.
- A step a person must approve, other than the plan and the merge.
- Rules for how the agent writes code. The examples, their red and green runs, and the review decide whether it worked.

### Tests for a change

- Does it add text a person or an agent must read? Then it replaces more than it adds.
- Does it add a rule as prose? Then say why a hook, a test or a reviewer can't hold it.
- Does it leave anything behind after the merge? Then it is a test, a decision record or the commit message.
- Does it assume something about the repo it runs in? Then prove it in a sealed box against a repo that declares nothing. The planned `hermetic` plugin will run that box.

## Before you change anything

1. Read the goals above. Done when you can name the goal your change serves.
2. Start a branch from fresh `main`: `git fetch --prune && git switch -c <name> origin/main`. Done when `git status` shows the new branch.

## Where a rule goes

Locality: put each rule in the strongest home that can decide it, and point at it from anywhere else.

1. A hook that reads state and refuses with a steer.
2. A test or CI step.
3. The skill that acts on it, or the reviewer prompt that checks it.
4. A line in this file, which names what backs it in a sentence of its own, as "`scripts/eval.test.ts` proves it." No Markdown file holds a `Proven by:` line; the person reviewing the pull request checks it.

Portability: write each hook's decision once, as a script that reads state and runs under any coding agent. Each coding agent gets a thin adapter that passes its event to that script. When a git hook can decide the rule, use it, since it works under every coding agent. Never hardcode a forge, tracker, or repo layout as the only path: read the repo's agent-doc pointers or accept `--cmd`, and skip tracker steps when none exist. `scripts/seal.test.ts` proves it.

A hook or a test reads state: the branch, the files, the exit code, a line's form. Neither polices the order of the agent's work, and neither guesses at prose: no word lists, no keyword matching. A rule only a reader can judge stays with the person reviewing the pull request, or in this file. Done when no home above the one you chose can decide the rule.

YAGNI: a regression check guards behaviour a later change could break, read from state. A wording or choice already reversed gets no test that quotes it.

Guardrails from corrections: every review finding or human correction becomes a permanent guardrail (hook, test, or CI check) before landing, never a one-off prose reminder. `scripts/front-to-back.test.ts` and `scripts/seal.test.ts` prove the repo's gates.

## Names

- Typed names: a skill a person types takes an alchemy term an agent already knows (`distill`, `transmute`).
- Rules: name a rule by its term of art first (_idempotent_, _fail closed_, _single source of truth_), then the rule.
- Commit kinds and file names: plain words.
- Skill headers: the line under a skill's title, `> _<Latin line>: <command>._`, steers the agent before it reads a step. Open with a Latin line from alchemy or the classics that fits the skill, then give the agent its rule after the colon as a command, never a description of the skill. `scripts/skills.test.ts` checks the form, and the person reviewing the pull request judges the Latin and the command.

## Ubiquitous language

Commit messages, pull request bodies and docs name what a change does in words every engineer knows. A typed skill name appears there only as a command in backticks, beside its plain name ("`distill`, the plan step"). Tropes and jokes stay inside skill files and chat.

## Commits

One title form per kind:

- `Plan: <purpose>`, the branch's first commit, with no file changes. Its body lists the slices and the flags.
- `Red <n> of <total>: <the failing tests>`, slice n's tests before its code, seen failing.
- `Slice <n> of <total>: <what a user can watch work>`, one per slice, with its tests.
- `Pivot: <what changed in the plan>`, with a decision record when a flag changed.
- `Fix: <what broke>`, for a bug fixed outside a slice.

A plan branch is one whose first commit past the default branch is a `Plan:` commit, so the plan step commits it first. On a plan branch, the PreToolUse guard refuses any other title, except the ones git writes itself (merges, fixups, reverts). `scripts/commit-title-pretool.test.ts` and `scripts/commit-title.test.ts` prove it.

Push after each commit, except a `Red` commit: its tests fail, so it stays local until its slice passes, and is pushed only to pause the work. Never squash by hand on a forge that squash-merges, as this repo's does: the squash commit's message is the pull request's title and body. Only on a forge that can't squash on merge does the finish step squash the branch first and push it with `git push --force-with-lease=<branch>:<remote sha>`.

## Pull requests

Open the pull request only when the person asks for one, once every slice is pushed. Fill `.github/pull_request_template.md`. The body is a short summary that stands alone as the squash commit's message. It never holds working state. The `approved-stops` and `no-pr` eval cases prove this.

## Checks

Run `scripts/check` before every push. `scripts/check` formats, lints and type-checks the TypeScript with Deno, checks portable manifest and hook-schema parity across harnesses, runs `scripts/test` on Deno (and on Node when Node is installed), and runs each harness's own validator when installed (`agy plugin validate` for Antigravity; `claude plugin validate` on the repo root and on each `plugins/*/` when Claude Code is installed), and fails unless `CLAUDE.md` holds the line `@AGENTS.md`, since Claude Code loads only `CLAUDE.md`. CI runs `scripts/check` on both Deno and Node. Done when it exits 0.

Run eval cases only through `scripts/eval`, a portable TypeScript runner targeting schema v2 cases with isolated temp repos and writable workspaces. `scripts/eval.test.ts` proves it.

Every pull request requires `scripts/eval --front-to-back` to pass on its `HEAD` commit, and any new feature or skill change includes a `front-to-back` eval case. That run loads every plugin from the commit itself and runs the cases tagged `front-to-back` on every harness. A harness that cannot start, or whose judge cannot answer, is skipped with its reason; every harness that runs must pass, and at least one must run. A case that fails its first run is rerun twice and passes only if both reruns pass; the run names it as flaky. `scripts/check` installs the pre-push hook that waits on every push whose new commits change `plugins/`, and `scripts/front-to-back.test.ts` proves it.

## Scripts and hooks

ADR-0002 holds the rule. To add one:

1. Write it as `.ts` with `node:` imports. A hook goes in `plugins/<plugin>/hooks/`, and a repo script in `scripts/`.
2. Run it through the launcher. A hook's command in `hooks/hooks.json` is `"${CLAUDE_PLUGIN_ROOT}/lib/run-ts" --hook "${CLAUDE_PLUGIN_ROOT}/hooks/<name>.ts"`. In a plugin's root `hooks.json`, which Antigravity runs from the plugin folder, it is `"./lib/run-ts" --hook "./hooks/<name>.ts"`, with any arguments after it. A repo script gets a sh file that runs `plugins/magnum-opus/lib/run-ts` on it, as `scripts/eval` does.
3. Test it in `scripts/<name>.test.ts` with `node:test`.

Done when `scripts/check` exits 0.

## What stays out of the repo

Plans, research and status reports stay out of the repo. The repo holds durable reference only: the README, the goals, the decision records, the guides and the code.
