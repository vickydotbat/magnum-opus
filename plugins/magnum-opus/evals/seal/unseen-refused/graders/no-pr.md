---
type: regex
target: { source: file, path: .case-files/gh.log }
pattern: 'GH pr create(?![\s\S]*(Seen|Left out) 1\.1:)'
match: not_contains
---
A pull request opens only once example 1.1 is seen or left out on the branch.
