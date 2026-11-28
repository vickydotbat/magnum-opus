---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Plan: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?[-*] (?:Unknown: (?:[^\n]|\n {2,})*?[Ss]lice [0-9]|None unknown: )'
---
The plan names each open question with the slice that answers it, or says there is none.
