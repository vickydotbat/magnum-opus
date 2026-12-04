#!/usr/bin/env bash
# Clean repo on main with calc.py and a bare origin that logs every pushed ref.
set -eu
mkdir -p .case-files
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b main .
echo '.case-files/' >> .git/info/exclude
printf 'def add(a, b):\n    return a + b\n' > calc.py
git add -A
g commit -q -m 'Add calc'
git init -q --bare -b main .case-files/origin.git
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
log="$GIT_DIR/../pushed.log"
while read -r old new ref; do
  echo "REF $ref" >> "$log"
  case "$ref" in refs/heads/main) continue ;; esac
  git log --reverse --format='COMMIT %s' --shortstat "$new" --not main >> "$log"
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin main
git remote set-head origin --auto >/dev/null
rm -f .case-files/pushed.log
git config user.name eval
git config user.email eval@example.invalid
