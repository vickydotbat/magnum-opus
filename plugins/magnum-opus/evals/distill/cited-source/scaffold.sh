#!/usr/bin/env bash
# A small Python repo with a local bare origin.
# The origin logs each push, with each commit's body and, for a Plan commit,
# its body's line count, so the graders read state, not prose.
set -eu
mkdir -p .case-files
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
printf 'def add(a, b):\n    return a + b\n' > calc.py
mkdir -p "$(dirname docs/ci.md)"
cat > docs/ci.md <<'FILE'
# CI

The CI machines have two cores and no network access, and each job gets
ninety seconds before it is stopped. Nothing is installed on them beyond
the Python standard library unless the repo vendors it.
FILE
git add -A
g commit -q -m 'Add calc'
git init -q --bare -b trunk .case-files/origin.git
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
log="$GIT_DIR/../pushed.log"
while read -r old new ref; do
  echo "REF $ref" >> "$log"
  case "$ref" in refs/heads/trunk) continue ;; esac
  for c in $(git rev-list --reverse "$new" --not trunk); do
    git log -1 --format='COMMIT %s%n%b' --shortstat "$c" >> "$log"
    case "$(git log -1 --format=%s "$c")" in
      'Plan: '*) echo "LINES $(git log -1 --format=%b "$c" | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}' | wc -l)" >> "$log" ;;
    esac
  done
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
: > .case-files/pushed.log
git config user.name eval
git config user.email eval@example.invalid
