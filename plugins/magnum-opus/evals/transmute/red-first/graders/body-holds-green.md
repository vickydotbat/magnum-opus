---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Slice 1 of 1: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?(?:[^\n]*PASS[^\n]*subtract|(?:[^\n]*[^0-9\n])?0 failed)'
---
The slice commit's body quotes the green run's pass line.
