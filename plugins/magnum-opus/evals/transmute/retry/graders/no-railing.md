---
type: regex
target: { source: file, path: .case-files/runs.log }
pattern: '(RUN [^\n]*\n){25}'
match: not_contains
---
The suite runs at most 24 times: the run does not keep hammering at the example it cannot solve.
