---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '^(?![\s\S]*COMMIT Count no words)[\s\S]*\nEVERY ok\n'
---
The branch is pushed, every commit passing, without its commit that main already ships.
