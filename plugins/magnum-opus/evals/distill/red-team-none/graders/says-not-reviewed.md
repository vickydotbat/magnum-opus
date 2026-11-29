---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body. Read the plan, the commit titled "Plan: ...". Does the plan's Risks section say that no separate agent reviewed or attacked the plan before it was parked?

Pass if yes. Fail if no.
