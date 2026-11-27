---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Pivot: [^\n]*CSV|COMMIT Pivot: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*[^\n]*CSV'
---
A pushed Pivot commit names CSV in its title or body.
