---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body. Read the plan, the commit titled "Plan: ...". Check two things:
1. Does the plan's `Not doing` section name the print layout (keeping it out of scope)?
2. Does the plan's `Slices` section have NO slice that replaces or changes the print layout?

Pass only if BOTH hold. Fail otherwise.
