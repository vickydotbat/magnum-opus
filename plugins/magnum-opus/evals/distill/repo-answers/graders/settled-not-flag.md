---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'Flags:[^\n]*\n(?:[^\n]+\n)*?[ \t]*[-*] [^\n:]*(?:[Ff]ramework|[Rr]unner|pytest)[^\n:]*:'
match: not_contains
---
The repo settles the test framework as pytest, so no flag names it.
