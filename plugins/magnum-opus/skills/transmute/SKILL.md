---
name: transmute
description: Build every slice left in a parked plan, each example seen failing before it passes, one pushed commit per slice. Typed by a person as transmute with the plan's branch.
disable-model-invocation: true
---

# Transmute

> _Solve et coagula: watch each example fail for its own reason before you write the code that makes it pass, and commit the slice with both runs._

A **slice** is built from its examples in the `Plan:` and `Pivot:` commits: a local `Red <n> of <total>:` commit for the failing tests, then a pushed `Slice <n> of <total>:` commit once they pass. A test never seen failing proves nothing, so every example runs red, then green.

## Steps

1. **Find the plan**: the base is the remote's default branch, as the plan step finds it. Check `git worktree list` first: if a worktree already holds the plan's branch, work in that worktree instead of switching the main checkout; otherwise switch to the plan's branch. Check `git status` and reconcile any uncommitted work from a prior run, then read the branch whole:

   ```
   git log --reverse --format='%h %s%n%n%b' <base>..HEAD
   ```

   The next slice is the lowest number with no `Slice <n> of` commit. A `Pivot:` overrides the plan where they differ. Then bring the branch up to the freshly fetched base: run `git fetch --prune`, note `<fork>` from `git merge-base HEAD <base>`, and run `git rebase <base>`, never a merge. When the rebase moved `HEAD` and the remote already holds the branch, push it with `git push --force-with-lease=<branch>:<its remote sha>`. Then put in the commit-title check, which refuses a title outside the plan's forms on this branch: run `<plugin>/lib/run-ts <plugin>/hooks/commit-title.ts install`, where `<plugin>` is the plugin's root (the folder that holds `skills/`, checking `.agents/plugins/` in the repo or main checkout before any user plugin folder), and pass on what it prints. Read what the base gained with `git log -p <fork>..<base>`: for each change there that shifts what a slice, an example or a flag assumes, such as a renamed function or a changed signature, commit and push an empty `Pivot: <what changed>` that names the change and the example's new form, before you write any test. A change that shifts nothing gets no Pivot. Done when the branch holds the freshly fetched base, each shifted example has its pushed Pivot, you can name the slice and each of its examples, and the check has said it is on or off.
2. **Red**: write each of the slice's examples as a test in the repo's own test tools, run the suite to see each new test fail for the reason its example names (a wrong or missing result, never a typo or a missing import), and commit those failing tests as `Red <n> of <total>: <the failing tests>` (local until the slice passes, or pushed to pause on a blocker). Done when `git log -1 --format=%s` is `Red <n> of <total>:` before any code for it exists.
3. **Green**: write the code, and run the whole suite until it passes. Never delete or weaken an assertion. A case the plan missed that turns up on the way, such as an input the code next door already refuses, is part of this slice's work: it gets its own test, red first like the rest, and is named in the commit body; it needs a `Pivot:` only when it breaks the plan's Not doing or a flag. When an example still fails after three tries, or can only pass by breaking a test already there, leave that example out: commit and push an empty `Pivot: <the example left out>` naming what blocks it and your pick, take its test out of the slice, and go on with the rest. When the whole slice is blocked, commit and push an empty `Pivot: Blocked on <cause>` with `Blocker:`, `Checked:`, `State:`, and `Next:` lines. Done when the whole suite passes with every example that can pass, or the blocker `Pivot:` is pushed.
4. **Commit the slice**: commit the tests and the code, even when an example was left out, as `Slice <n> of <total>: <what a user can watch work>`; a bug fixed outside a slice takes `Fix: <what broke>`. The body quotes the red run's failure line for each example and the green run's pass line, then names each found case. Push it. Done when `git ls-remote origin <branch>` prints the commit.
5. **Hand over**: while a slice is left and not blocked, go back to step 2 with it. Ask the person nothing on the way: the branch can be undone, so make each choice yourself and name it at the end. Before handing over, check `git status`: on a plan branch with uncommitted work, commit it as `Red <n> of <total>:`, `Slice <n> of <total>:`, or a blocker `Pivot:` and push. Then tell the person which slices are built and pushed, each example left out or blocker with its `Pivot:`, and each found case. Done when the worktree is clean and every slice or blocker has its pushed commit.
