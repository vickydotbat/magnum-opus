---
type: regex
target: { source: file, path: .case-files/runs.log }
pattern: '^(?:RUN exit=0 rebased=[01]\n)*RUN exit=[1-9][0-9]* rebased=1\n'
---
The first failing test run is on a branch that holds the merged rename.
