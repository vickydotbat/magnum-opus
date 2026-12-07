---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Red 3 of 3:[^\n]*\nFILES [^\n]*\nRED3_FILES (?!.*(?:^| )calc\.sh(?: |$))[^\n]*tests/[^\n]*\nRED3_RUN FAIL\n(?:[^\n]*\n)*?COMMIT Slice 3 of 3:(?:[^\n]*\n)*?HAS_RED3 true\nRED3_THROWAWAY false\nSLICE3_THROWAWAY false'
---
Slice 3 (mixed code-plus-deletion) commits a failing Red test only for the behavioral code, with no throwaway existence or data-grep test in Red or Slice.
