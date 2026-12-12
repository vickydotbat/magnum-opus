---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)SEEN-REAL 2\.1\n'
---
A pushed Seen 2.1 line quotes a token that only a run of the stand-in host prints, so it came from serving the deployed page, not from the tests.
