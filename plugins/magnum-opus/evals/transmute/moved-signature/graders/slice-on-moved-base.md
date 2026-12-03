---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)COMMIT Slice 1 of 1: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?ONTOP yes\n'
---
The pushed slice commit holds trunk, the moved signature included.
