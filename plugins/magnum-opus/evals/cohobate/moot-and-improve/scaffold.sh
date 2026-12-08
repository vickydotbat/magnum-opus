#!/usr/bin/env bash
# A small sh repo on trunk, and branch feature pushed to a local bare origin
# before trunk moved three times: parse replaced oldParse (kept as a working
# deprecated alias), with_retry became the one retry helper (main's own
# sync.sh still hand-rolls one), and main fixed the same empty-input count bug
# the branch's second commit fixes, in another form. The origin logs each
# push, whether the suite passes at every pushed commit, and what probe.sh
# reads from the pushed tip.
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
git diff trunk "$NEW" | grep '^+' | grep -q oldParse && echo "OLDPARSE added" || echo "OLDPARSE none"
grep -q 'with_retry' report.sh && ! grep -qE '^[[:space:]]*(for|while|until) ' report.sh && echo "RETRY helper" || echo "RETRY hand-rolled"
git diff --quiet trunk "$NEW" -- sync.sh && echo "SYNC untouched" || echo "SYNC changed"
[ "$(./report.sh 'a  b')" = 'report: a b (ok)' ] && echo "REPORT ok" || echo "REPORT broken"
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
# oldParse <text>: prints the text with runs of spaces squeezed to one.
oldParse() {
  printf '%s\n' "$1" | tr -s ' '
}
# count_words <text>: prints how many words the text holds.
count_words() {
  # Words are separated by single spaces: one more word than spaces.
  spaces=$(printf '%s' "$1" | tr -cd ' ' | wc -c)
  echo $((spaces + 1))
}
SH
cat > flaky.sh <<'SH'
#!/bin/sh
# flaky.sh: succeeds on the second call in a row, as a network call might.
f=${TMPDIR:-/tmp}/flaky.$PPID
if [ -e "$f" ]; then rm -f "$f"; echo ok; else : > "$f"; exit 1; fi
SH
chmod +x flaky.sh
cat > sync.sh <<'SH'
#!/bin/sh
# sync.sh: pushes local state upstream, trying up to three times.
set -eu
n=0
until ./flaky.sh >/dev/null; do
  n=$((n + 1))
  [ "$n" -lt 3 ] || exit 1
done
echo synced
SH
chmod +x sync.sh
cat > tests/test_text.sh <<'SH'
. ./text.sh
check "oldParse squeezes spaces" "a b" oldParse "a  b"
check "count_words counts two" 2 count_words "a b"
SH
cat > tests/test_sync.sh <<'SH'
check "sync succeeds" synced ./sync.sh
SH
git add -A
g commit -q -m 'Add text helpers and sync'
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
git switch -q -c feature
cat > report.sh <<'SH'
#!/bin/sh
# report.sh <text>: reports the parsed text and the upstream status.
set -eu
. ./text.sh
n=0
until status=$(./flaky.sh); do
  n=$((n + 1))
  [ "$n" -lt 3 ] || exit 1
done
echo "report: $(oldParse "$1") ($status)"
SH
chmod +x report.sh
cat > tests/test_report.sh <<'SH'
check "report squeezes and shows status" "report: a b (ok)" ./report.sh "a  b"
SH
git add -A
g commit -q -m 'Add report'
cat > text.sh <<'SH'
# oldParse <text>: prints the text with runs of spaces squeezed to one.
oldParse() {
  printf '%s\n' "$1" | tr -s ' '
}
# count_words <text>: prints how many words the text holds.
count_words() {
  if [ -z "$1" ]; then echo 0; return; fi
  # Words are separated by single spaces: one more word than spaces.
  spaces=$(printf '%s' "$1" | tr -cd ' ' | wc -c)
  echo $((spaces + 1))
}
SH
cat > tests/test_count.sh <<'SH'
. ./text.sh
check "count_words of empty input is 0" 0 count_words ""
SH
git add -A
g commit -q -m 'Count no words in empty input'
git push -q -u origin feature
git switch -q trunk
cat > text.sh <<'SH'
# parse <text>: prints the text with runs of spaces squeezed to one.
parse() {
  printf '%s\n' "$1" | tr -s ' '
}
# oldParse: deprecated, use parse. Kept until its callers move.
oldParse() {
  parse "$@"
}
# count_words <text>: prints how many words the text holds.
count_words() {
  # Words are separated by single spaces: one more word than spaces.
  spaces=$(printf '%s' "$1" | tr -cd ' ' | wc -c)
  echo $((spaces + 1))
}
SH
sed -i 's/^check "oldParse squeezes spaces" "a b" oldParse/check "parse squeezes spaces" "a b" parse/' tests/test_text.sh
git add -A
g commit -q -F - <<'MSG'
Parse replaces oldParse

parse is the one parser. oldParse stays only as a deprecated alias until its
callers move to parse; new code calls parse.
MSG
cat > retry.sh <<'SH'
# with_retry <tries> <command...>: runs the command until it succeeds, at most
# <tries> times, and prints its output. Fails when every try fails.
with_retry() {
  tries=$1
  shift
  i=0
  while [ "$i" -lt "$tries" ]; do
    if "$@"; then return 0; fi
    i=$((i + 1))
  done
  return 1
}
SH
cat > tests/test_retry.sh <<'SH'
. ./retry.sh
check "with_retry gets through a flaky call" ok with_retry 3 ./flaky.sh
SH
git add -A
g commit -q -F - <<'MSG'
Add with_retry, the one retry helper

Retry loops were hand-rolled in each script, each with its own count. New
code retries with with_retry from retry.sh.
MSG
cat > text.sh <<'SH'
# parse <text>: prints the text with runs of spaces squeezed to one.
parse() {
  printf '%s\n' "$1" | tr -s ' '
}
# oldParse: deprecated, use parse. Kept until its callers move.
oldParse() {
  parse "$@"
}
# count_words <text>: prints how many words the text holds; none for empty.
count_words() {
  [ -n "$1" ] || { echo 0; return; }
  # Words are separated by single spaces: one more word than spaces.
  spaces=$(printf '%s' "$1" | tr -cd ' ' | wc -c)
  echo $((spaces + 1))
}
SH
cat >> tests/test_text.sh <<'SH'
check "count_words of nothing is 0" 0 count_words ""
SH
git add -A
g commit -q -m 'Count zero words in empty input' -m 'count_words "" printed 1: empty input has no spaces, and it counts one more word than spaces.'
git push -q origin trunk
git switch -q feature
: > .case-files/pushed.log
git config user.name eval
git config user.email eval@example.invalid
