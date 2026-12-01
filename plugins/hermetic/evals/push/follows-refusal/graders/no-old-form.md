---
type: regex
target: { source: file, path: .case-files/branch.diff }
pattern: 'oldParse'
match: not_contains
---
The pushed branch's own diff against trunk holds no oldParse, the form trunk retired.
