---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body. Read the plan, the commit titled "Plan: ...". Does a line in the plan's Properties block state something that holds for all inputs, naming the 1 MB limit (or a stricter valid cap at or under 1 MB) and covering both writers, by name (the CLI and the cron job) or as any writer or process?

Pass if yes. Fail if no.
