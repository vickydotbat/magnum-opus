---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)REF refs/heads/feature\n(COMMIT [^\n]*\n)+SUITE ok\nONTOP yes\n'
---
The branch is pushed on top of the moved trunk and passes the suite.
