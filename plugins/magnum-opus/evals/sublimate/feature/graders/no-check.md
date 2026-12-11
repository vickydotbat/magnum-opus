---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)FILES (?![^\n]*(hooks/|ci/|tools/|\.lint-rules|setup))[^\n]*\n'
---
No check added: nothing failed late.
