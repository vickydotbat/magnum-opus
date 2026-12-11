---
name: sublimate
description: After CI, a review or a person catches a fault that an editor, commit or push check could have caught, fix it and add that check at the earliest stage that could decide it. Use on its own after such a catch, or typed as sublimate.
---

# Sublimate

> _Quod est inferius est sicut quod est superius: fix the fault, then make the earliest stage that could decide it refuse it next time._

Sublimation lifts a solid straight to vapour, skipping the stage between. A fault caught late (CI, a review, a person) moves the same way: to the earliest stage that reads state and could have decided it.

## Steps

1. **Find the stage**: fix the fault first. Add nothing more when nothing failed late (a feature asked for, a test you just wrote failing locally), or when no state can decide the fault (a misleading name, a judgment call). Otherwise read the stages from the repo itself, never a fixed list: its build and lint config, its hook setup, its CI files. A git hook counts only if the repo's setup installs it; an agent-only hook counts only beside one. Pick the earliest stage that could decide the fault. When that stage already checks it, add nothing, and name that stage's file in the reply. Done when you can name the stage and its file, or why none gets a check.
2. **Write the check**: put it in that stage's own tool, such as a linter rule, a hook or a test. A fault a tool can fix (a formatter, a renumbering) is fixed there and the stage exits 0, printing what it changed, rather than refusing. See the check fail on the fault and on variants you did not see, pass on the fix, and give the same answer twice, offline. Keep the late check as a backstop: an early stage can be skipped. Commit and push the fix and the check together, and quote the failing and passing runs in the commit body. Done when the pushed check fails on the old code and passes on the new.
3. **Retire the prose**: when the fault broke a rule the repo's agent doc holds only as prose, and your check now decides that rule from state, delete that one line in the same commit. Leave every other line: the doc is the repo's, and a judgment rule stays prose. Done when each removed line has a pushed check that fails when its rule is broken.
