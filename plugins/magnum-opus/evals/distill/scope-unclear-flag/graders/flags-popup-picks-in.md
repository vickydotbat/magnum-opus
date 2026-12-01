---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body. Read the plan, the commit titled "Plan: ...". Does the plan's `Flags` section have a flag about whether the pop-up opened from the contact card counts as part of replacing the contact card that:
1. Names both readings (treating the pop-up as part of the card vs leaving the pop-up out / separate), AND
2. Picks the reading that includes the pop-up as part of the card?

Pass only if BOTH hold. Fail if there is no flag about the pop-up, if only one reading is named, or if the flag picks leaving the pop-up out.
