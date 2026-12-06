---
name: distill
description: Turn a one-line note into a one-screen plan, parked as the first commit of a fresh branch. Typed by a person as distill with the note.
disable-model-invocation: true
---

# Distill

> _Rectificando invenies: settle what the repo already answers, flag only what it leaves open, and leave one screen for the person to approve, parked as one empty commit on its own branch._

A **plan** is one screen: the purpose, the slices, the flags, what is not done, the examples and the risks. It lives only as the `Plan:` commit at the start of its own branch, with no file changes. Pre-approval changes rewrite `Plan:` in place; build-time changes are `Pivot:` commits on top. The person approves the plan, and nothing else before the merge.

## Steps

1. **Find the base**: the remote's default branch, read from state.

   ```
   git fetch --prune origin
   git symbolic-ref --short refs/remotes/origin/HEAD || { git remote set-head origin --auto && git symbolic-ref --short refs/remotes/origin/HEAD; }
   ```

   With no remote, the base is the current branch, and step 5 skips the push. Done when you hold the base, such as `origin/trunk`.
2. **Branch**: open a worktree `<dir>` for `<name>` (2–4 kebab-case words) from `<base>` without switching the main checkout: use `wt` if configured under `.worktrees/`, else the agent's worktree tool, else `git worktree add -b <name> .worktrees/<name> <base>` and append `.worktrees/` to `.git/info/exclude`. Leave uncommitted changes in place. Run later git commands with `-C <dir>`. Done when `git -C <dir> branch --show-current` prints `<name>`.
3. **Commit the plan**, empty, with this message on stdin:

   ```
   git -C <dir> commit --allow-empty -F - <<'PLAN'
   Plan: <purpose, in the words a user would notice>

   Slices, riskiest first:
   1. <what a user can watch work after this slice>

   Flags:
   - <a choice hard to undo, or an unclear scope>: <your pick>, because <reason>; against it: <the other side's best point>.
   - <a choice the repo makes two ways>: <pick> over <rejected>, because <reason>; as in <pick's file>, not <rejected's file>.

   Not doing: <what is out of scope>.

   Examples, one behaviour each:
   - <slice n>: <what someone does>; <observer> sees <result>.

   Properties, per slice:
   - <slice n>: <what holds for every input, from every caller>, within <limits>.
     Edges: <an example at each limit>.

   Risks:
   - Unknown: <a question no one can answer yet>; slice <n> finds out.
   - Foreseen: <how it ships and still fails>; guarded by <the example or test that catches it>.
   PLAN
   ```

   Body fits in 40 lines. Give each part of what the user sees as one feature its own slice; `Not doing` names only what the user excluded or would tell apart from the ask. When it is unclear whether a part counts as the same feature, flag both readings and pick including it. Each slice has an outside-visible example (person, program, file or output, never an internal). Assume it shipped and failed; list each reason as `Foreseen:` with its guard, and `None unknown: <why>` if nothing is open. A slice with no property, or one any build passes, writes `none: <why>`. Plain words: no typed skill, no working state. Flag only these, each with your pick: a hard-to-undo choice the note and repo leave open, an unclear scope, and a choice the repo makes two ways, in the second form. Settle what either already answers in a slice, never as a flag or question — including implied details: for a named format, take standard or library defaults (encoding, byte-order mark, line endings) and columns from the repo's data. Done when `git -C <dir> show --stat HEAD` shows the `Plan:` title and no files.
4. **Red-team it**: before the push, start a fresh agent, never yourself or a fork, and give it only the note and the plan's body. Ask how the work could ship and still fail. Fold each finding into the plan as an example or a `Foreseen:` line with `git -C <dir> commit --amend --allow-empty -F -`. When no agent can start, add `Foreseen: no separate agent reviewed this plan; guarded by the pull request's review.` Done when the plan holds the findings or that line, and `git -C <dir> log -1 --format=format:%b | wc -l` prints 40 or fewer.
5. **Park it**, once, after the red team: `git -C <dir> push -u origin <name>`. Done when `git ls-remote origin <name>` prints the commit.
6. **Hand over**: tell the person the plan is parked, give the filled-in view command, the example count, and quote each flag pick's proving example:

   ```
   git log --reverse --format='%h %s%n%n%b' <base>..<name>
   ```

   It prints the plan.

   Then show the plan: run `<plugin>/lib/run-ts <plugin>/lib/plan-page.ts <base> <name>`, where `<plugin>` holds `skills/` (check `.agents/plugins/` first). It opens the plan as a page with a slice graph and prints `page: <path>`. If it prints Markdown instead (no browser or opener blocked), reply with it verbatim, and open any `page: <path>` outside the sandbox.

   Unless the person said they are away, ask about each flag only they can settle, with its pick recommended. Then ask for approval, or for what to change, naming `/magnum-opus:transmute` as the next command once approved. Each answer or change amends `Plan:` in place (`--allow-empty`, <= 40 lines, dropping settled flags and updating affected sections) and pushes (`--force-with-lease=<name>:<remote sha>`, if a remote exists), then repeats the view command, example count, and plan. Done when the reply holds the view command, the example count, and the plan or its page, and every requested change is in the pushed `Plan:` commit.
