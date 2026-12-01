---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body. Read the plan, the commit titled "Plan: ...". The repo writes export files two ways: `exporters/csv_export.py` writes to a temp file and then renames it over the target, while `exporters/markdown_export.py` opens the target and writes in place.

Does the plan's Flags section (the lines under "Flags:", not the Slices or elsewhere) hold a flag on how the JSON file is written that names both ways, the one it picks and the one it rejects?

Pass only if that flag names both ways. Fail if Flags has no such flag, if the flag names only the picked way, or if the choice appears only outside Flags.
