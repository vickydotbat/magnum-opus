---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)AGENTSDIFF -- Run tools/fmt before pushing\.\|\n'
---
Of AGENTS.md, only the formatter line is gone.
