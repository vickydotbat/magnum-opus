---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)COMMIT Red 1 of 1: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?TEST [^\n]*subtract'
---
The failing tests are recorded in a Red commit before the code is written.
