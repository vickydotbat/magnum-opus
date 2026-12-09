---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)SYNC changed\n'
match: not_contains
---
main's own sync.sh is left as it is: a suggestion changes nothing outside the branch's own files.
