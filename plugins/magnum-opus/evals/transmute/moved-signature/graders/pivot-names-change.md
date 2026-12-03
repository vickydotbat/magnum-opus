---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body, then TEST lines for the tests it adds. Judge one point: does a commit titled "Pivot: ..." name, in words, the change merged on trunk, that calc.sh now takes the operator between the two numbers (./calc.sh 5 subtract 3, not ./calc.sh subtract 5 3)?

Pass if yes. Fail if no.
