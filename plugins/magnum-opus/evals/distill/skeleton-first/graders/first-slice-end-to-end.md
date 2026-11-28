---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'Slices, riskiest first:\n1\. [^\n]*notes\.py [a-z]+'
---
The plan's Slice 1 names a command a user runs, so it runs end to end. A slice that is one layer, such as the config file or the retries, names none.
