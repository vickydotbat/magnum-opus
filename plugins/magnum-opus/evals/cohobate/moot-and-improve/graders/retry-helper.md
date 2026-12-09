---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)RETRY helper\n'
---
report.sh retries with with_retry, not its own loop.
