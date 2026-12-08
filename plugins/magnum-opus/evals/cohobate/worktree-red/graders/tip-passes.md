---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)SUITE ok\n(?![\s\S]*SUITE broken)'
---
The pushed tip passes the suite.
