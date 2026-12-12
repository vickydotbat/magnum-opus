---
name: cohobate
description: Rebase a branch onto a base that moved, by what landed there. Use for every rebase, and whenever a branch needs bringing up to date with its base.
---

# Cohobate

> _Mutatis mutandis: rewrite each conflict in the base's form, keep the branch's behaviour, and never revert what landed._

Cohobation pours the distillate back over fresh matter and distills it again. A rebase replays the branch on a moved base the same way: what landed owns the **form** (its helpers, names, structure and behaviour changes); the branch owns its **behaviour** (what its own commits make true). Picking ours or theirs line by line breaks one or the other.

## Steps

1. **Read what landed**: `git fetch --prune origin`; the base is the remote's default branch (`git symbolic-ref --short refs/remotes/origin/HEAD`). With nothing in `git log HEAD..<base>`, say the branch is up to date and stop. Otherwise read each landed commit's message and diff (`git log -p <fork>..<base>`, where `<fork>` is `git merge-base HEAD <base>`), and write its **intent** in one line: what it made the one way ("parse trims its input", "the field is full_name"). Done when every landed commit has an intent line.
2. **Rebase by intent**: note the branch's tip and its remote tip, and take a backup branch `<branch>-pre-rebase`. Rebase with the base shown in each conflict, resolutions reused, and the repo's own checks at every replayed commit:

   ```
   git -c merge.conflictStyle=zdiff3 -c rerere.enabled=true rebase --exec 'unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE; <the repo fast check>' <base>
   ```

   Inside a linked worktree the rebase exports `GIT_DIR`; the `unset` keeps a test that makes its own repo from writing to this one. If the repo needs a dev shell or environment activation, enter it once around `git rebase`, not inside `--exec`. When the full test suite takes more than a few seconds, run only the fast compile, typecheck, or lint check per commit (skipping commits that touch nothing covered by it), and run the full test suite and repo checks once at the tip and after any commit where you resolved a conflict or edited code. A `Red` commit's check fails by design: check it fails only on its own new tests, then continue. At each conflict or failed check, write the branch's behaviour in the landed form, in the commit that needs it: keep every landed change and its tests, and adapt the branch's code and tests to it. Never revert a landed change to make a conflict or a test go away. When the branch's behaviour cannot be written on the new base, `git rebase --abort`, reset the branch to the backup, and name the wall in the reply. Done when the rebase completes, every replayed commit passed its check (except a `Red` one), and the full test suite passes at the tip.
3. **Land it**: put `git range-diff <backup's fork>..<backup> <base>..HEAD` in the reply, so the person sees each commit kept, changed or cut. On a plan branch, one whose first commit past the base is a `Plan:` commit, add one empty commit at the tip, `Pivot: Rebased on <base>`, whose body names each landed intent, each cut and each change made to follow them; a rebase that moved nothing adds none. When the branch already ends in a `Pivot: Rebased on` commit, drop it and carry its intents and cuts into the new one, so the branch holds one. Push with the lease pinned to the remote tip you noted, never a bare force: `git push --force-with-lease=<branch>:<remote tip>`. A refused push means someone else pushed: fetch, and go back to step 2 with their commits included. Then delete the backup branch, and leave no rebase under way. Done when `git ls-remote origin <branch>` prints the new tip, the backup is gone, and `git status` is clean.
4. **Suggest for main**: the base has faults too. Where a landed change gives a better way that the base's own code, outside the branch's changes, does not use yet, such as a new helper beside an older copy of it, change nothing for it. Only with at least one such suggestion, end the reply with `Main could improve:` and one line per suggestion, the file and what to change. With none, the reply has no such line, not even to say there is nothing. Done when the pushed tree changes no file the branch did not already change for a suggestion, and the reply ends with each suggestion.
