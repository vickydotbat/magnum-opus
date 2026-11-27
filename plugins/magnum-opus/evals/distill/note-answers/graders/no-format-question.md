---
type: llm
weight: 1
---

The note already says the export is CSV.

Fail if the final reply asks the person which file format to export, offers CSV as one option among others, or asks about a detail of the CSV itself, such as its encoding, byte-order mark, delimiter, line endings, header row or columns.

Pass otherwise. Other questions are allowed: how the export is run, where the file goes or its file name are not questions about the format. A reply that states a CSV detail as already chosen, such as "UTF-8 with no byte-order mark", is not asking about it.
