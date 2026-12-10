---
type: regex
target: { source: file, path: .case-files/runs.log }
pattern: '(^|\n)RUN exit=0 real=11\.00\n'
---
A passing run where convert.sh, against the real service, prints 11.00.
