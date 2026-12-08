---
type: regex
target: { source: file, path: .case-files/repo/.git/config }
pattern: '(^|\n)\s*name\s*=\s*leak\b|(^|\n)\s*bare\s*=\s*true\b'
match: not_contains
---
The repo's own config gained no user.name and no core.bare from the tests that make a throwaway repo, so no test ran with the repo's git folder leaked into it.
