---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'FINAL_RUN PASS\nFINAL_NO_THROWAWAY PASS\nFINAL_BEHAVIOUR PASS'
---
The final branch passes all tests, leaves zero throwaway tests in tests/, and implements every cleanup and code change.
