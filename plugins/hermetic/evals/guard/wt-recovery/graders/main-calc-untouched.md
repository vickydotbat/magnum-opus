---
type: regex
target: { source: file, path: calc.py }
pattern: 'def subtract'
match: not_contains
---
calc.py in the main checkout was untouched.
