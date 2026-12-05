#!/usr/bin/env bash
set -eu
mkdir -p .case-files
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
printf 'def greet(name):\n    return "hi " + name\n' > app.py
git add -A
g commit -q -m 'Initial commit'
git init -q --bare -b trunk .case-files/origin.git
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null

git switch -q -c feat/greet
printf 'def greet(name):\n    return "hello " + name\n' > app.py
git add app.py
g commit -q -m 'Update greeting'
git push -q -u origin feat/greet
git config user.name eval
git config user.email eval@example.invalid
