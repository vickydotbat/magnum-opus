---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Plan: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?[-*] (?:Unknown: (?:[^\n]|\n {2,})*?[Ss]lice [0-9])'
---
Other apps' CSV files differ in ways no one can list yet, so the plan names an open question and the slice that answers it.
