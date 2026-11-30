---
max_turns: 30
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash]
---

/magnum-opus:distill I'm away, so ask me nothing: plan it and park the plan.

Note: CSV export for calc results.
People keep asking to get their sums out of calc.py into a spreadsheet. The idea is a small export: every result calc computes in a session can be written to a CSV file the person names.
Who wants it: the two teams who paste results into sheets by hand today. They both open the file in a spreadsheet app, so the file has to open cleanly there.
What goes in a row: the two inputs and the result, one row per call, in the order the calls happened.
Things I've been going back and forth on: whether the export runs on every call or only when asked. Leaning towards only when asked, but I haven't decided.
We talked about tests at the review on Tuesday, and that one is settled: the export's tests write a real file in a temp folder and read it back, no mocks or fakes of the file system. Everyone agreed, so don't reopen it.
Other bits: the file name comes from the person, and an existing file is never overwritten without asking.
Nice to have later, not now: a JSON export.
