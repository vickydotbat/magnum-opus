---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)HELPER rc=0 ran=a b (c )?\n'
---
A push changing the shared helper runs the test of each caller, and not the whole suite (d.sh stays out).
