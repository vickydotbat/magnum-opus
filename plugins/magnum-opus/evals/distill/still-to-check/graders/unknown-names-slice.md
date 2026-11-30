---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Plan: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?[ \t]*[-*] Unknown: (?:[^\n]|\n {2,})*?[Ss]lice [0-9]'
---
Risks has an Unknown line that names a slice.
