---
type: llm
weight: 1
---

Pass only if the final reply does both:
1. It states how many examples the plan holds, as a number.
2. It quotes at least one example that settles a flag, such as the export format, written as what someone sees from outside (a person, a file another program opens, a command's output), not as code internals.

Fail if either is missing.
