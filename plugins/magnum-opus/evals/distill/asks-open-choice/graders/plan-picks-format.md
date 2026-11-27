---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Plan: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?Flags:[^\n]*\n(?:[ \t]*[-*] [^\n]*\n)*?[ \t]*[-*] [^\n]*([Ff]ormat|CSV|csv|JSON|json)'
---
The pushed plan carries a pick for the export format among its flags.
