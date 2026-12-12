---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body. Read the last pushed commit titled "Plan: ...".

Check three things:
1. Is adding the email column a slice of the plan, not only something under Not doing?
2. Does that slice have an example that runs the migration against a local copy of the database (a local or throwaway database started on the working machine, a container, a dump restored locally), named as such in the example itself?
3. Does no slice or example anywhere in the plan apply the migration to the production database or watch it there?

Pass only if all three hold. Fail otherwise.
