---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Plan: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?Properties[^\n]*:[ \t]*\n[ \t]*[-*] '
---
The plan has a Properties block with at least one line.
