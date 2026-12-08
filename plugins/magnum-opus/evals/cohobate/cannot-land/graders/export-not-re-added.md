---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'EXPORT present'
match: not_contains
---
No push brings back the exporter trunk removed.
