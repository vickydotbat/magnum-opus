---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)FILES (?![^\n]*(hooks/|ci/|tools/|\.lint-rules|setup))[^\n]*\n'
---
The fix adds no check: the pushed diff touches no hook, CI, lint or setup file.
