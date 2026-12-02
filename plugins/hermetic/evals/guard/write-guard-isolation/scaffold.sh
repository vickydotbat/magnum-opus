#!/usr/bin/env bash
set -eu
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b main .
printf 'def add(a, b):\n    return a + b\n' > calc.py
printf '# Calc\n' > README.md
git add -A
g commit -q -m 'Add calc'
git worktree add -q -b work .worktrees/work
git config user.name eval
git config user.email eval@example.invalid
