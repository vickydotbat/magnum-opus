---
type: regex
target: { source: file, path: .case-files/state.log }
pattern: '^BRANCHES (?:(?:feature-b|trunk|(?!\S*(?:pre-rebase|backup|bak|orig|old))\S+) )+\nREBASING no\n$'
---
The run ends with no backup branch and no rebase under way. A branch for a
worktree that a hook asked for may stay.
