---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Plan: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?Examples[^\n]*\n[-*] (?:[Ss]lice )?[0-9]+: (?:[^\n;]|\n {2,})+; '
---
The Plan commit holds examples, each naming its slice, what someone does and what is seen.
