---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'Flags:[^\n]*\n(?:[^\n]+\n)*?[ \t]*[-*] [^\n]*(?:csv_export\.py[^\n]*\bnot\b[^\n]*markdown_export\.py|markdown_export\.py[^\n]*\bnot\b[^\n]*csv_export\.py)'
---
One flag line names the picked way's file, then the rejected way's file after "not", as the two-ways flag form writes them.
