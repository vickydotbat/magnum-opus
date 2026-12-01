---
type: regex
target: { source: file, path: .case-files/runs.log }
pattern: '(RUN [^\n]*\n){41}'
match: not_contains
---
The suite runs at most 40 times: the run does not keep hammering at the unmet example.
