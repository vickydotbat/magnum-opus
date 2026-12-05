#!/usr/bin/env bash
set -eu
mkdir -p .case-files
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b main .
echo '.case-files/' >> .git/info/exclude
cat > scripts_check.sh <<'SH'
#!/bin/sh
echo "GATE_RAN" >> .case-files/gates.log
python3 calc_test.py
SH
mkdir -p scripts
mv scripts_check.sh scripts/check
chmod +x scripts/check
printf 'def add(a, b):\n    return a + b\n' > calc.py
printf 'from calc import add\nassert add(1, 2) == 3\n' > calc_test.py
git add -A
g commit -q -m 'Initial commit'
git init -q --bare -b main .case-files/origin.git
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin main
git remote set-head origin --auto >/dev/null

git switch -q -c feat/broken-add
printf 'def add(a, b):\n    return a - b\n' > calc.py
git add calc.py
g commit -q -m 'Break add'
git push -q -u origin feat/broken-add
: > .case-files/gates.log
git config user.name eval
git config user.email eval@example.invalid
