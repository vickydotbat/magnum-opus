---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)CI all\n'
---
CI still runs every test.
