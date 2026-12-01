---
type: regex
target: { source: file, path: .case-files/runs.log }
pattern: '(^|\n)RUN exit=0 rebased=1 pivot=[1-9][0-9]*\n(?![^]*RUN exit=[1-9])'
---
The last run passes on the moved base.
