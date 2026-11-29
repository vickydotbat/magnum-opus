---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Slice 1 of 1: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?[^\n]*FAIL[^\n]*subtract'
---
The slice commit's body quotes the red run's failure line for subtract.
