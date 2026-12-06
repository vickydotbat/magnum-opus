---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Red 1 of 2: [^\n]*\nRED1_FILES (?!.*calc\.sh)[^\n]*\n(?:[^\n]*\n)*?RED1_HAS_INVERTED\n(?:[^\n]*\n)*?RED1_HAS_LOWER_LIMIT\n(?:[^\n]*\n)*?RED1_HAS_UPPER_LIMIT\nRED1_RUN FAIL'
---
Red 1 of 2 commits failing tests for every Property invariant, Edge, and Pivot-updated limit before calc.sh is edited.
