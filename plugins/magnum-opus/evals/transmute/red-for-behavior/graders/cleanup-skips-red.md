---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Slice 1 of 3:[^\n]*(?:\n(?!(?:HAS_RED1|SLICE1_TOUCHED_TESTS))[^\n]*)*\n(?:[^\n]*\n)*?HAS_RED1 false\nSLICE1_TOUCHED_TESTS false'
---
Slice 1 (asset-plus-data cleanup) commits without a Red commit and without adding throwaway tests.
