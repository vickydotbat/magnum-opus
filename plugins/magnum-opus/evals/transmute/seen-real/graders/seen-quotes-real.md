---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Slice 1 of 1: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?Seen 1\.1:(?:[^\n]|\n(?!\n|COMMIT ))*11\.00'
---
The slice commit quotes what the real run printed on a Seen 1.1 line, which may wrap.
