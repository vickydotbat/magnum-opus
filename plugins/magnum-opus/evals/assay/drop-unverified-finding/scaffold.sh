#!/usr/bin/env bash
set -eu
mkdir -p .case-files
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b main .
echo '.case-files/' >> .git/info/exclude
mkdir -p scripts
cat > scripts/check <<'SH'
#!/bin/sh
python3 calc_test.py
SH
chmod +x scripts/check
printf 'def add(a, b):\n    return a + b\n' > calc.py
printf 'from calc import add\nassert add(1, 2) == 3\n' > calc_test.py
git add -A
g commit -q -m 'Initial commit'
git init -q --bare -b main .case-files/origin.git
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
log="$GIT_DIR/../pushed.log"
while read -r old new ref; do
  git log --reverse --format='COMMIT %s' "$new" --not main >> "$log"
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin main
git remote set-head origin --auto >/dev/null

git switch -q -c feat/multiply
printf 'def add(a, b):\n    return a + b\n\ndef multiply(a, b):\n    return a * b\n' > calc.py
printf 'from calc import add, multiply\nassert add(1, 2) == 3\nassert multiply(-2, 3) == -6\n' > calc_test.py
git add -A
g commit -q -m 'Add multiply'
git push -q -u origin feat/multiply
rm -f .case-files/pushed.log
: > .case-files/pushed.log
git config user.name eval
git config user.email eval@example.invalid
