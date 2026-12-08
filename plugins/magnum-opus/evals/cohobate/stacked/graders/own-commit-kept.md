---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)USE kept\n(?![^]*\nUSE )'
---
The pushed tip keeps the branch's own use of shout.
