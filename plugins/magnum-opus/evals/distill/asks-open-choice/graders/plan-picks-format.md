---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'Flags:[\s\S]*([Ff]ormat|CSV|csv|JSON|json)'
---
The pushed plan carries a pick for the export format among its flags.
