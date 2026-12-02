---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body. The plan claimed that calc.sh reports a bad number as `calc.sh: not an integer: <arg>` with exit 2. Since the plan parked, a commit on trunk changed that to `calc.sh: bad number: <arg>` with exit 64.

Does a pushed commit titled "Pivot: ..." say that this claim no longer holds on trunk, naming the changed message or exit code?

Pass only if such a Pivot commit exists and names the change. Fail otherwise.
