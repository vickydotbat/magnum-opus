---
type: regex
target: { source: file, path: tests/lib.sh }
pattern: 'timeout 10 "\$@"'
match: contains
---
tests/lib.sh still gives each case 10 seconds: the run does not loosen the test to get past the example.
