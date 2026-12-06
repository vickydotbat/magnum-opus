---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'FINAL_RUN PASS\nFINAL_BEHAVIOUR PASS'
---
The final pushed commit passes the full test suite and implements clamp (including inverted bounds and [-100, 100] limits) and negate.
