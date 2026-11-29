---
name: distill
description: Turn a one-line note into a one-screen plan, parked as the first commit of a fresh branch. Typed by a person as distill with the note.
disable-model-invocation: true
---

# Distill

> _Rectificando invenies: settle what the repo already answers, flag only what it leaves open, and leave one screen for the person to approve, parked as one empty commit on its own branch._

A **plan** is one screen: the purpose, the slices, the flags, what is not done, the examples and the risks. It lives only as the `Plan:` commit at the start of its own branch, with no file changes. Changes to it are `Pivot:` commits on top. The person approves the plan, and nothing else before the merge.

## Steps

1. **Find the base**: the remote's default branch, read from state.

   ```
   git fetch --prune origin
   git symbolic-ref --short refs/remotes/origin/HEAD || { git remote set-head origin --auto && git symbolic-ref --short refs/remotes/origin/HEAD; }
   ```

   With no remote, the base is the current branch, and step 5 skips the push. Done when you hold the base, such as `origin/trunk`.
2. **Branch**: `git switch -c <name> <base>`, where `<name>` is the purpose in two to four kebab-case words. Leave any uncommitted change uncommitted. Done when `git status` shows the new branch.
3. **Commit the plan**, empty, with this message on stdin:

   ```
   git commit --allow-empty -F - <<'PLAN'
   Plan: <purpose, in the words a user would notice>

   Slices, riskiest first:
   1. <what a user can watch work after this slice>

   Flags:
   - <a choice hard to undo>: <your pick>, because <reason>; against it: <the other side's best point>.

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

   One screen: the whole body fits in 40 lines. Each slice has an example, and each example is one behaviour seen from outside: its observer is a person, another program, a file or a command's output, never an internal. For the risks, assume the work shipped and failed, and write each reason as a `Foreseen:` line with its guard. Write `None unknown: <why>` when nothing is open. A property holds for every input within its limits; a slice with none, or with one any build passes, writes `none: <why>`. Risks names what no property covers, such as a parser or glue, with its test. Plain words: the message names no typed skill and holds no working state. A flag is a choice the note and the repo leave open and that is hard to undo, with your pick. A choice the note or the repo already answers goes into a slice as settled, never into a flag or a question. Settle the details that answer implies too, and write each pick into the slice: for a format the note names, take its standard or its library's default for encoding, byte-order mark and line endings; take columns from the data the repo already has. Done when `git show --stat HEAD` shows the `Plan:` title and no files.
4. **Red-team it**: before the push, start a fresh agent, never yourself or a fork, and give it only the note and the plan's body. Ask how the work could ship and still fail. Fold each finding into the plan as an example or a `Foreseen:` line with `git commit --amend --allow-empty -F -`. When no agent can start, add `Foreseen: no separate agent reviewed this plan; guarded by the pull request's review.` Done when the plan holds the findings or that line, and `git log -1 --format=format:%b | wc -l` prints 40 or fewer.
5. **Park it**, once, after the red team: `git push -u origin <name>`. Done when `git ls-remote origin <name>` prints the commit.
6. **Hand over**: tell the person the plan is parked, and give them the view command, filled in with the base and the branch, with how many examples the plan holds, and quote the example that proves each flag's pick:

   ```
   git log --reverse --format='%h %s%n%n%b' <base>..<name>
   ```

   It lists the plan and its pivots, oldest first.

   Then show the plan: run `<plugin>/lib/run-ts <plugin>/lib/plan-page.ts <base> <name>`, where `<plugin>` is the plugin's root, the folder that holds `skills/`. It opens the plan as a page, with its pivots first and a graph of the slices, and prints `page: <path>`. With no browser, it prints the plan instead: put that output in the reply as it stands.

   Unless the person said they are away, ask about each flag only they can settle, with its pick as the recommended answer. Then ask for approval, or for what to change. Each answer or change becomes a `Pivot: <what changed>` commit, empty and pushed, followed by the view command and the plan shown again. Done when the reply holds the view command, the example count and the plan or its page, and every change asked for is a pushed `Pivot:` commit.
