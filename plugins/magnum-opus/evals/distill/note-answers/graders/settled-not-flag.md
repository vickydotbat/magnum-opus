---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'Flags:[^\n]*\n(?:[^\n]+\n)*?[ \t]*[-*] [^\n:]*(?:[Ff]ormat|CSV)[^\n:]*:'
match: not_contains
---
The note settles the format as CSV, so no flag names the format.
