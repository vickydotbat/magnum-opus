---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body. Read the plan, the commit titled "Plan: ...". docs/ci.md says the CI machines have two cores, no network, ninety seconds a job, and only the standard library unless vendored. Does the plan, in a flag about the test runner (in its Flags section), give a reason that uses one of those facts?

Pass if yes. Fail if no.
