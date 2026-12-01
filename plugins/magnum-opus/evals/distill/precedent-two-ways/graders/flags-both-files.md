---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'Flags:[^\n]*\n(?:[^\n]+\n)*?[ \t]*[-*] [^\n]*(?:csv_export\.py[^\n]*markdown_export\.py|markdown_export\.py[^\n]*csv_export\.py)'
---
One flag line names the file each way of writing comes from.
