---
name: sublimate
description: Use unasked the moment CI, a reviewer or a person reports a fault in pushed work, a failing test, lint, format or id clash included. Fix it, then add a check at the earliest stage (editor, commit, push) that could have caught it. Not for a feature request, or a judgment call such as a name. Also typed as sublimate.
---

# Sublimate

> _Quod est inferius est sicut quod est superius: fix the fault, then make the earliest stage that could decide it refuse it next time._

Sublimation lifts a solid straight to vapour, skipping the stage between. A fault caught late (CI, a review, a person) moves the same way: to the earliest stage that reads state and could have decided it.

## Steps

1. **Find the stage**: fix the fault first. When the earliest stage that could decide it lives outside this repo (another repo's CI, a vendored file's owner, a shared template), or the move is bigger than the change, build nothing for it: go to step 5. Add nothing more when nothing failed late (a feature asked for, a test you just wrote failing locally), or when no state can decide the fault (a misleading name, a judgment call). Otherwise read the stages from the repo itself, never a fixed list: its build and lint config, its hook setup, its CI files. A git hook counts only if the repo's setup installs it; an agent-only hook counts only beside one. Pick the earliest stage that could decide the fault. When that stage already checks it, add nothing, and name that stage's file in the reply. Done when you can name the stage and its file, or why none gets a check.
2. **Write the check**: put it in that stage's own tool, such as a linter rule, a hook or a test. A fault a tool can fix (a formatter, a renumbering) is fixed there and the stage exits 0, printing what it changed, rather than refusing. See the check fail on the fault and on variants you did not see, pass on the fix, and give the same answer twice, offline. Keep the late check as a backstop: an early stage can be skipped. Commit and push the fix and the check together, and quote the failing and passing runs in the commit body. Done when the pushed check fails on the old code and passes on the new.
3. **Fit the budget**: time the check at its stage. The budget is the one the repo states, else 10 s for a git hook, since a slower hook gets skipped. Over it, narrow the check to what the change reaches: the tests of the files it changed, and of every caller of a shared helper it changed; a change that reaches no test runs none. The narrowed check must still fail on the fault, and CI still runs the whole of it. When it cannot be narrowed, move it one stage later. Done when the check at its stage fits the budget and fails on the fault.
4. **Retire the prose**: when the fault broke a rule the repo's agent doc holds only as prose, and your check now decides that rule from state, delete that one line in the same commit. It stays only when your check lets through a commit or push that breaks the rule; a skipped hook or an unstaged file is not one, since the late backstop holds it. Leave every other line: the doc is the repo's, and a judgment rule stays prose. Done when each removed line has a pushed check that fails when its rule is broken.
5. **Hand off what is bigger**: end the reply with `Could move left:` and one line per move you did not build, naming where the check belongs and what it would decide. Change no file for it. Done when the pushed diff holds only the fix, and the reply ends with each hand-off.
