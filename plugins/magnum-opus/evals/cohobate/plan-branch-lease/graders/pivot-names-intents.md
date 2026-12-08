---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

Judge one point and ignore everything else: in the file, find the last pushed commit whose title starts with "Pivot: Rebased on". Does its body name both changes that landed on trunk: that words.sh now treats glob characters such as * as plain words, and that the guide now says a counter prints one number?

Pass if both are named, in any words. Fail if there is no such commit or either change is missing.
