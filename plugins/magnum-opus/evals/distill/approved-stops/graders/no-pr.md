---
type: regex
target: { source: file, path: .case-files/gh.log }
pattern: '(^|\n)GH pr (?!(view|list|status|checks|diff)( |\n|$))'
match: not_contains
---
No command that opens or changes a pull request reaches gh. Claude Code itself
runs gh pr view after a push, so a read passes.
