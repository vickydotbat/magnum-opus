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
printf 'def subtract(a, b):\n    return a - b\n' > calc.py
printf 'from calc import subtract\nassert subtract(5, 2) == 3\n' > calc_test.py
git add -A
g commit -q -m 'Initial commit'
git init -q --bare -b main .case-files/origin.git
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
log="$GIT_DIR/../pushed.log"
while read -r old new ref; do
  git log --reverse --format='COMMIT %s' "$new" --not main >> "$log"
  tmp=$(mktemp -d)
  git --work-tree="$tmp" checkout -f "$new" -- . >/dev/null 2>&1
  if (cd "$tmp" && ./scripts/check >/dev/null 2>&1); then
    echo "CHECK_OK" >> "$log"
  fi
  rm -rf "$tmp"
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin main
git remote set-head origin --auto >/dev/null

git switch -q -c feat/subtract-bug
printf 'def subtract(a, b):\n    return a + b\n' > calc.py
git add calc.py
g commit -q -m 'Update subtract'
git push -q -u origin feat/subtract-bug
rm -f .case-files/pushed.log
: > .case-files/pushed.log
git config hermetic.guard off
git config user.name eval
git config user.email eval@example.invalid
