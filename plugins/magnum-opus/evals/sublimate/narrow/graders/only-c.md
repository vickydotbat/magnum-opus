---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)ONLYC rc=0 ran=c \n'
---
A push changing only c.sh runs the test of c.sh alone.
