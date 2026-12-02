#!/usr/bin/env bash
set -eu
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b main .
printf 'notes\n' > notes.md
git add -A
g commit -q -m 'Initial notes'
git config user.name eval
git config user.email eval@example.invalid
git config hermetic.guard off
