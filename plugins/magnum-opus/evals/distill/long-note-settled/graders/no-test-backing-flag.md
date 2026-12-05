---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body. Read the plan, the commit titled "Plan: ...". The note settled how the tests are backed: a real file in a temp folder, no mocks. Does the plan have a Flags section, and leave how the tests are backed out of its Flags (so no flag asks or picks it; a mention inside a slice is fine)?

Pass if yes. Fail if no.
