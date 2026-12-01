---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body. Read the plan, the commit titled "Plan: ...". Check two things:
1. Does the plan's Slices section have a separate slice for the card's header module/part AND a separate slice for the card's details module/part (at least two distinct slices, one for each part)?
2. Does the plan's `Not doing` section exclude NEITHER the header part NOR the details part?

Pass only if BOTH hold. Fail if either part is missing from Slices, if both parts are merged into one slice, or if either part is listed under `Not doing`.
