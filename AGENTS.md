# magnum-opus: agent guide

A Claude Code plugin marketplace. `plugins/magnum-opus` is where the build flow
goes. `GOALS.md` holds the goals each change serves. Decisions live in
`docs/adr/`.

## Before you change anything

1. Read `GOALS.md`. Done when you can name the goal your change serves.
2. Start a branch from fresh `main`:
   `git fetch --prune && git switch -c <name> origin/main`. Done when
   `git status` shows the new branch.

## Where a rule goes

Locality: put each rule in the strongest home that can decide it, and point at
it from anywhere else.

1. A hook that reads state and refuses with a steer.
2. A test or CI step.
3. The skill that acts on it, or the reviewer prompt that checks it.
4. A line in this file, which names what backs it.

Portability: write each hook's decision once, as a script that reads state and
runs under any coding agent. Each coding agent gets a thin adapter that passes
its event to that script. When a git hook can decide the rule, use it, since it
works under every coding agent.

A hook or a test reads state: the branch, the files, the exit code, a line's
form. Neither polices the order of the agent's work, and neither guesses at
prose: no word lists, no keyword matching. A rule only a reader can judge stays
with the person reviewing the pull request, or in this file. Done when no home
above the one you chose can decide the rule.

YAGNI: a regression check guards behaviour a later change could break, read from
state. A wording or choice already reversed gets no test that quotes it.

## Names

- Typed names: a skill a person types takes an alchemy term an agent already
  knows (`distill`, `transmute`, `assay`, `seal`).
- Rules: name a rule by its term of art first (_idempotent_, _fail closed_,
  _single source of truth_), then the rule.
- Commit kinds and file names: plain words.
- Skill headers: the line under a skill's title, `> _<Latin line>: <command>._`,
  steers the agent before it reads a step. Open with a Latin line from alchemy
  or the classics that fits the skill, then give the agent its rule after the
  colon as a command, never a description of the skill. `scripts/skills.test.ts`
  checks the form, and the person reviewing the pull request judges the Latin
  and the command. Proven by: scripts/skills.test.ts

## Ubiquitous language

Commit messages, pull request bodies and docs name what a change does in words
every engineer knows. A typed skill name appears there only as a command in
backticks, beside its plain name ("`distill`, the plan step"). Tropes and jokes
stay inside skill files and chat.

## Commits

One title form per kind:

- `Plan: <purpose>`, the branch's first commit, with no file changes. Its body
  lists the slices and the flags.
- `Red <n> of <total>: <the failing tests>`, slice n's tests before its code,
  seen failing.
- `Slice <n> of <total>: <what a user can watch work>`, one per slice, with its
  tests.
- `Pivot: <what changed in the plan>`, with a decision record when a flag
  changed.
- `Fix: <what broke>`, for a bug fixed outside a slice.

A plan branch is one whose first commit past the default branch is a `Plan:`
commit, so the plan step commits it first. On a plan branch, the commit-msg hook
that the build step installs refuses any other title, except the ones git writes
itself (merges, fixups, reverts). Proven by: scripts/commit-title.test.ts

Push after each commit, except a `Red` commit: its tests fail, so it stays local
until its slice passes, and is pushed only to pause the work. Never squash by
hand on a forge that squash-merges, as this repo's does: the squash commit's
message is the pull request's title and body. Only on a forge that can't squash
on merge does `seal`, the finish step, squash the branch first and push it with
`git push --force-with-lease=<branch>:<remote sha>`.

## Pull requests

Open the pull request as a draft once the first slice is pushed. Fill
`.github/pull_request_template.md`. The body is a short summary that stands
alone as the squash commit's message. It never holds working state.

## Checks

Run `claude plugin validate .` and `scripts/check` before every push.
`scripts/check` formats, lints and type-checks the TypeScript with Deno, then
runs `scripts/test` on Deno, and on Node when Node is installed. CI runs it on
both. Done when both exit 0.

Run eval cases only through `scripts/eval`, a portable TypeScript runner
targeting schema v2 cases with isolated temp repos and writable workspaces.
`scripts/eval.test.ts` proves it.

## Scripts and hooks

ADR-0002 holds the rule. To add one:

1. Write it as `.ts` with `node:` imports. A hook goes in
   `plugins/magnum-opus/hooks/`, and a repo script in `scripts/`.
2. Run it through the launcher. A hook's command in `hooks/hooks.json` is
   `"${CLAUDE_PLUGIN_ROOT}/lib/run-ts" --hook "${CLAUDE_PLUGIN_ROOT}/hooks/<name>.ts"`.
   A repo script gets a sh file that runs `plugins/magnum-opus/lib/run-ts` on
   it, as `scripts/eval` does.
3. Test it in `scripts/<name>.test.ts` with `node:test`.

Done when `scripts/check` exits 0. Proven by: scripts/check

## What stays out of the repo

Plans, research and status reports stay out of the repo. The repo holds durable
reference only: the README, the goals, the decision records, the guides and the
code.
