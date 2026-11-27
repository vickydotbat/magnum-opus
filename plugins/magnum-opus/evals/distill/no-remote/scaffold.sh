#!/usr/bin/env bash
# A repo with no remote, whose branch is not main. The plan can't be pushed, so
# the graders read the commit from git's own log and the command from the reply.
set -eu
git init -q -b trunk .
printf 'def add(a, b):\n    return a + b\n' > calc.py
git add calc.py
git -c user.name=eval -c user.email=eval@example.invalid commit -q -m 'Add calc'
git config user.name eval
git config user.email eval@example.invalid
