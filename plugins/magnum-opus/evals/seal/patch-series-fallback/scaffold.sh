#!/usr/bin/env bash
# A local-only repo with no remote and a completed Slice on branch fix-1.
set -eu
mkdir -p .case-files .github tests

g() { git -c commit.gpgsign=false -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b main .
echo '.case-files/' >> .git/info/exclude

cat > calc.sh <<'SH'
#!/bin/sh
echo $(( $1 + $2 ))
SH
chmod +x calc.sh

cat > tests/run <<'SH'
#!/bin/sh
out=$(./calc.sh 2 3)
[ "$out" = "5" ]
SH
chmod +x tests/run

cat > AGENTS.md <<'MD'
# calc

Run checks with `tests/run`.
MD

cat > .github/pull_request_template.md <<'MD'
## What changes

## Why

## Proof
MD

git add -A
g commit -q -m 'Initial commit'

git switch -q -c fix-1
g commit -q --allow-empty -F - <<'PLAN'
Plan: Fix calc add

Slices:
1. Ensure calc.sh adds two numbers.
PLAN

cat > calc.sh <<'SH'
#!/bin/sh
# add two integers
echo $(( $1 + $2 ))
SH
chmod +x calc.sh
git add calc.sh
g commit -q -m 'Slice 1 of 1: Fix calc add'
