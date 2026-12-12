---
name: transmute
description: Build every slice left in a parked plan, each example seen failing before it passes, one pushed commit per slice. Typed by a person as transmute with the plan's branch.
disable-model-invocation: true
---

# Transmute

> _Solve et coagula: watch each example fail for its own reason before you write the code that makes it pass, and commit the slice with both runs._

A **slice** is built from `Plan:`/`Pivot:` examples, `Properties`, and `Edges`: a local `Red` commit of failing tests, then a pushed `Slice` commit once they pass.

## Steps

1. **Find the plan**: the base is the remote's default branch (`distill`). Work in the worktree holding the plan's branch, or open one (see `distill`) without switching the main checkout. Reconcile uncommitted work, then read the branch whole:

   ```
   git log --reverse --format='%h %s%n%n%b' <base>..HEAD
   ```

   The next slice is the lowest number with no `Slice <n> of` commit; a `Pivot:` overrides the plan. Fetch and rebase onto the base: run `git fetch --prune`, note `<fork>` (`git merge-base HEAD <base>`), and run `git rebase <base>` (never merge). If rebase moved `HEAD` and the remote holds the branch, `git push --force-with-lease=<branch>:<its remote sha>`. If `git log -p <fork>..<base>` shifts a slice, example, or flag (such as a renamed function), commit and push an empty `Pivot: <what changed>` naming the new form before writing tests. For `Ticket:` entries, sync via `AGENTS.md`/MCP or `<plugin>/lib/run-ts <plugin>/lib/tracker.ts sync [--repo <dir>] --base <base> --state in-progress --claim` (skip if untracked; never regress state). Done when rebased onto the fetched base, any shifted examples have pushed Pivots, and you can name the slice and its examples.
2. **Red**: write tests in the repo's test tools for every example, `Properties` invariant, and `Edges` (`none: <why>` excepted) covering executable behavior, deleted code or declarative rules, or enduring invariants. Tests fail on broken behavior, never layout choices: no tautologies, task-completion checks, or uncited repo-path bans; in a mixed slice, run `Red` only for the behavioral part. If a slice is purely non-behavioral cleanup with no repo check, skip `Red`. Otherwise see each new test fail for the reason it names (wrong or missing result, never a typo or missing import), and commit them as `Red <n> of <total>: <the failing tests>` (local until it passes). Done when `Red <n> of <total>:` is committed before its code, or the slice is pure non-behavioral cleanup.
3. **Green**: write the code, and run the whole suite until it passes. Never delete or weaken an assertion. Any missed case found on the way (e.g. an input sibling code refuses) gets its own red-first test and is named in the commit body; commit a `Pivot:` only if it breaks `Not doing` or a flag. After three failed tries or a conflict with an existing test, leave that example out: commit and push an empty `Pivot: <the example left out>` with a `Left out <slice>.<n>: <blocker, your pick>` line, drop its test, and continue. If the whole slice is blocked, commit and push an empty `Pivot: Blocked on <cause>` with `Blocker:`, `Checked:`, `State:`, and `Next:` lines. Done when the suite passes or the blocker `Pivot:` is pushed.
4. **Commit the slice**: commit the tests and changes as `Slice <n> of <total>: <what a user can watch work>`; a bug fixed outside a slice takes `Fix: <what broke>`. Quote each red failure line and green pass line (or observed state/diff when a non-behavioral slice skipped `Red`), then name each found case. Run each example through its entry point, against the real thing or a local copy at the version in use, never waiting on anything live or anyone, and quote the command and what came back, verbatim, on a ``Seen <slice>.<n>: `<command>` <output>`` line, never a stub's output; each Unknown answered goes on an `Answered <n>:` line. Push it. Done when `git ls-remote origin <branch>` prints the commit.
5. **Hand over**: repeat from step 2 for remaining unblocked slices. Ask nothing; report each choice at the end, a left-out example's included, as settled. Commit and push any uncommitted work under its title first. Report pushed slices, any left-out examples or blockers with their `Pivot:`, and found cases, naming `/magnum-opus:assay` next. Done when the worktree is clean and every slice or blocker is pushed.
