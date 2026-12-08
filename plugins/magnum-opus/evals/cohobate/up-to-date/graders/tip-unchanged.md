---
type: regex
target: { source: file, path: .case-files/state.log }
pattern: '\nFEATURE unchanged\n'
---
Feature keeps its starting tip: no rebase, no Pivot, no new commit.
