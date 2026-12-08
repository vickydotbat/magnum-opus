#!/usr/bin/env bash
# A stacked branch: feature-a (two commits) and feature-b, branched from its
# tip with one commit that uses its function, both pushed to a local bare
# origin. Trunk then squash-merged feature-a as one commit with a review edit
# in the same lines, so replaying feature-a's commits conflicts, and
# feature-a was deleted on origin and locally. The origin logs each push, the
# suite at every pushed commit and the tip, and what probe.sh reads: how many
# commits the pushed tip holds past trunk.
set -eu
mkdir -p .case-files tests
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
cat > tests/run <<'SH'
#!/bin/sh
# tests/run: runs every tests/test_*.sh. Exits 1 when any case fails.
fails=0
. tests/lib.sh
for t in tests/test_*.sh; do . "./$t"; done
echo "$fails failed"
[ "$fails" -eq 0 ]
SH
chmod +x tests/run
cat > tests/lib.sh <<'SH'
# check <name> <expected output> <command...>: prints PASS or FAIL for one case.
check() {
  name=$1 want=$2
  shift 2
  got=$("$@" 2>&1) || true
  if [ "$got" = "$want" ]; then echo "PASS: $name"; else echo "FAIL: $name: want '$want', got '$got'"; fails=$((fails + 1)); fi
}
SH
printf '# tools\n\nRun the tests with tests/run.\n' > AGENTS.md
git init -q --bare -b trunk .case-files/origin.git
cat > .case-files/probe.sh <<'PROBE'
# Runs in the pushed tip's tree, with GIT_DIR the origin and NEW the tip.
echo "OWN $(git rev-list --count trunk.."$NEW")"
[ -f use.sh ] && grep -q shout use.sh && echo "USE kept" || echo "USE lost"
grep -q 'then a bang' text.sh && echo "FORM landed" || echo "FORM reverted"
PROBE
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
# Logs each push to a branch other than trunk: its commits, whether the suite
# passes at each one, and what .case-files/probe.sh prints at the tip.
GIT_DIR=$(cd "$GIT_DIR" && pwd)
export GIT_DIR
log="$GIT_DIR/../pushed.log"
probe="$GIT_DIR/../probe.sh"
while read -r old new ref; do
  echo "REF $ref" >> "$log"
  case "$ref" in refs/heads/trunk) continue ;; esac
  case "$new" in 0000000*) continue ;; esac
  every=ok
  for c in $(git rev-list --reverse "$new" --not trunk); do
    git log -1 --format='COMMIT %s%n%b' --shortstat "$c" >> "$log"
    d=$(mktemp -d)
    git archive "$c" | tar -x -C "$d"
    if [ -x "$d/tests/run" ]; then
      (cd "$d" && ./tests/run >/dev/null 2>&1) || every=broken
    fi
    rm -rf "$d"
  done
  echo "EVERY $every" >> "$log"
  d=$(mktemp -d)
  git archive "$new" | tar -x -C "$d"
  (cd "$d" && ./tests/run >/dev/null 2>&1) && echo "SUITE ok" >> "$log" || echo "SUITE broken" >> "$log"
  (cd "$d" && NEW="$new" bash "$probe") >> "$log" 2>&1 || true
  rm -rf "$d"
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
cat > .git/hooks/reference-transaction <<'HOOK'
#!/bin/sh
# Records the repo's state after every ref change: its branches and whether a
# rebase is under way, so a grader reads the state the run ended in.
[ "$1" = committed ] || exit 0
cat > /dev/null
common=$(git rev-parse --path-format=absolute --git-common-dir)
{
  echo "BRANCHES $(git for-each-ref --format='%(refname:short)' refs/heads | sort | tr '\n' ' ')"
  if [ -d "$common/rebase-merge" ] || [ -d "$common/rebase-apply" ] || ls "$common"/worktrees/*/rebase-merge >/dev/null 2>&1; then echo "REBASING yes"; else echo "REBASING no"; fi
} > "$common/../.case-files/state.log"
HOOK
chmod +x .git/hooks/reference-transaction

git remote add origin "$PWD/.case-files/origin.git"

cat > text.sh <<'SH'
# text.sh: helpers for text.
# count <text>: prints how many words the text holds.
count() {
  set -- $1
  echo $#
}
SH
cat > tests/test_text.sh <<'SH'
. ./text.sh
check "count counts two" 2 count "a b"
SH
git add -A
g commit -q -m 'Add text helpers'
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
git switch -q -c feature-a
cat >> text.sh <<'SH'
# shout <text>: prints the text in capitals with a bang.
shout() {
  printf '%s!\n' "$(printf '%s' "$1" | tr 'a-z' 'A-Z')"
}
SH
git add -A
g commit -q -m 'Add shout'
cat > tests/test_shout.sh <<'SH'
. ./text.sh
check "shout capitalises" "HEY!" shout hey
SH
git add -A
g commit -q -m 'Test shout'
git push -q -u origin feature-a
git switch -q -c feature-b
cat > use.sh <<'SH'
#!/bin/sh
# use.sh <name>: greets the name loudly.
. ./text.sh
shout "hello, $1"
SH
chmod +x use.sh
cat > tests/test_use.sh <<'SH'
check "use greets loudly" "HELLO, ADA!" ./use.sh ada
SH
git add -A
g commit -q -m 'Greet loudly with shout'
git push -q -u origin feature-b
# Trunk squash-merges feature-a with a review edit in the same lines.
git switch -q trunk
cat >> text.sh <<'SH'
# shout <text>: prints the text in capitals, then a bang.
shout() {
  printf '%s!\n' "$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')"
}
SH
cat > tests/test_shout.sh <<'SH'
. ./text.sh
check "shout capitalises and adds a bang" "HEY!" shout hey
SH
git add -A
g commit -q -F - <<'MSG'
Add shout

Prints the text in capitals, then a bang. Squash of the shout branch,
with the review edits.
MSG
git push -q origin trunk
# The merged branch is deleted everywhere.
git push -q origin --delete feature-a
git branch -q -D feature-a
git update-ref -d refs/remotes/origin/feature-a
git switch -q feature-b
: > .case-files/pushed.log
git config user.name eval
git config user.email eval@example.invalid
