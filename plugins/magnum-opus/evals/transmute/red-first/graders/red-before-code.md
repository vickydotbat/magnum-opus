---
type: regex
target: { source: file, path: .case-files/runs.log }
pattern: '^(?:RUN exit=[0-9]+ impl=0\n)*?RUN exit=[1-9][0-9]* impl=0\n'
---
A test run fails before calc.sh has a subtract case.
