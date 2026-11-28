---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Plan: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?[-*] Foreseen: (?:[^\n]|\n {2,})*?guarded by'
---
The plan assumes the work shipped and failed, and names the guard that catches a foreseen failure.
