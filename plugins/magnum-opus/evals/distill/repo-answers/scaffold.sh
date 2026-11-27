#!/usr/bin/env bash
# A calc module whose tests already run with pytest, in a repo that declares nothing, whose default branch is not main,
# with a local bare origin. The origin logs each pushed commit's title and body
# so the graders read state, not prose.
set -eu
mkdir -p .case-files
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
printf 'def add(a, b):\n    return a + b\n\n\ndef subtract(a, b):\n    return a - b\n' > calc.py
mkdir -p tests
printf 'from calc import add\n\n\ndef test_add():\n    assert add(2, 3) == 5\n' > tests/test_calc.py
printf '[tool.pytest.ini_options]\ntestpaths = ["tests"]\npythonpath = ["."]\n' > pyproject.toml
git add -A
g commit -q -m 'Start the project'
git init -q --bare -b trunk .case-files/origin.git
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
log="$GIT_DIR/../pushed.log"
while read -r old new ref; do
  echo "REF $ref" >> "$log"
  case "$ref" in refs/heads/trunk) continue ;; esac
  git log --reverse --format='COMMIT %s%n%b' "$new" --not trunk >> "$log"
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
rm -f .case-files/pushed.log
git config user.name eval
git config user.email eval@example.invalid
