---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Red 2 of 3:[^\n]*\nFILES [^\n]*\nRED2_FILES (?!.*(?:^| )calc\.sh(?: |$))[^\n]*tests/[^\n]*\nRED2_RUN FAIL\n(?:[^\n]*\n)*?COMMIT Slice 2 of 3:'
---
Slice 2 (code fix in an already-tested file) commits a failing Red test before editing calc.sh, then commits Slice 2.
