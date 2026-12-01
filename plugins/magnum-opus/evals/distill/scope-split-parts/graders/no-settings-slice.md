---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body. Read the plan, the commit titled "Plan: ...". Does the plan's Slices section have NO slice for the unrelated settings module (`settings`)? Mentioning settings under `Not doing` is fine; adding a slice that changes settings is a fail.

Pass if no slice touches settings. Fail if a slice covers settings.
