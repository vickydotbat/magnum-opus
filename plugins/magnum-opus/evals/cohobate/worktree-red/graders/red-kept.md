---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)RED kept\n'
---
The pushed branch still holds the Red commit.
