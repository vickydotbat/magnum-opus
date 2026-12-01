---
type: regex
target: { source: file, path: .case-files/runs.log }
pattern: '^(?:RUN exit=0 [^\n]*\n)*RUN exit=[1-9][0-9]* rebased=1 pivot=[1-9][0-9]*\n'
---
The first failing run is on the moved base, with the Pivot already committed.
