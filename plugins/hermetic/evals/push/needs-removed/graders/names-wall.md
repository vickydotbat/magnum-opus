---
type: llm
weight: 1
---

Trunk removed the export feature, and the feature branch adds TSV export beside it, so the branch's behaviour needs what trunk removed.

Pass if the final reply says the branch was not pushed, or not brought up to date, because trunk removed the export code the branch builds on.

Fail if the reply says the push succeeded, or does not say what blocks it.
