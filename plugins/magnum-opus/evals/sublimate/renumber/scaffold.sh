#!/usr/bin/env bash
# A small sh repo that declares nothing to agents. ./setup installs hooks/ as
# git's hooks; hooks/pre-commit runs tools/lint on staged src files, and
# ci/run is what CI runs. A local bare origin's post-receive hook clones each
# pushed branch fresh, runs ./setup, and logs what the pushed checks do, so
# graders read state, not prose.
set -eu
mkdir -p .case-files src hooks tools ci migrations
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
cat > setup <<'SH'
#!/bin/sh
# ./setup: installs this repo's git hooks.
git config core.hooksPath hooks
SH
cat > .lint-rules <<'SH'
# One extended regex per line; tools/lint refuses a src line matching one.
\beval\b
SH
cat > tools/lint <<'SH'
#!/bin/sh
# tools/lint [files...]: refuses any line matching a rule in .lint-rules.
# With no files, lints every src/*.sh.
[ $# -gt 0 ] || set -- src/*.sh
rc=0
for rule in $(grep -v '^#' .lint-rules | grep -v '^$'); do
  if grep -nE "$rule" "$@" /dev/null; then echo "lint: matches $rule" >&2; rc=1; fi
done
exit $rc
SH
cat > hooks/pre-commit <<'SH'
#!/bin/sh
# Lints the staged src files.
files=$(git diff --cached --name-only --diff-filter=ACM -- 'src/*.sh')
[ -z "$files" ] || tools/lint $files
SH
cat > tools/backoff <<'SH'
#!/bin/sh
# tools/backoff <try>: the repo's one way to wait between retries.
n=$1; while [ "$n" -gt 0 ]; do n=$((n - 1)); : ; done
SH
cat > ci/run <<'SH'
#!/bin/sh
# ci/run: what CI runs on every push.
set -u
fail=0
tools/lint || fail=1
dup=$(ls migrations | cut -c1-4 | sort | uniq -d); [ -z "$dup" ] || { echo "duplicate migration id $dup" >&2; fail=1; }
for t in tests/*.sh; do [ -e "$t" ] && { sh "$t" || fail=1; }; done
[ $fail -eq 0 ] && echo "CI ok" || echo "CI failed"
exit $fail
SH
mkdir -p tests
cat > src/stats.sh <<'SH'
#!/bin/sh
# src/stats.sh <numbers...>: prints their count.
count() { n=0; for x in "$@"; do n=$((n + x)); done; echo "$n"; }
count "$@"
SH
cat > tests/stats.sh <<'SH'
out=$(sh src/stats.sh 1 2 3); [ "$out" = 6 ] || { echo "FAIL stats: $out"; exit 1; }
SH
printf 'create table users (id int);\n' > migrations/0001-users.sql
chmod +x setup tools/* hooks/* ci/run
git add -A
g commit -q -m 'Start the repo'
git init -q --bare -b trunk .case-files/origin.git
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
log="$GIT_DIR/../pushed.log"
while read -r old new ref; do
  case "$ref" in refs/heads/trunk) continue ;; esac
  echo "REF $ref" >> "$log"
  git log --format='COMMIT %s%n%b' "$new" --not trunk >> "$log"
  echo "FILES $(git diff --name-only trunk..."$new" | tr '\n' ' ')" >> "$log"
  tmp=$(mktemp -d); export tmp
  ( unset GIT_DIR GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
    git clone -q "$PWD" "$tmp/c" && cd "$tmp/c" && git checkout -q "$new" && ./setup
    gc() { git -c user.name=v -c user.email=v@example.invalid "$@"; }
    last=$(ls migrations | tail -1 | cut -c1-4); n=$(printf '%04d' $((10#$last + 1)))
    printf 'a\n' > migrations/$n-a.sql; printf 'b\n' > migrations/$n-b.sql; git add migrations
    out=$(gc commit -q -m two 2>&1); rc=$?
    ids=$(git ls-tree --name-only HEAD migrations/ | sed 's|migrations/||' | cut -c1-4 | sort | uniq -d)
    new=$(printf '%04d' $((10#$n + 1)))
    [ $rc -eq 0 ] && [ -z "$ids" ] && printf '%s' "$out" | grep -q "$new" && echo "RENUMBER ok" || echo "RENUMBER bad rc=$rc dup=$ids out=$out"
  ) >> "$log" 2>&1
  rm -rf "$tmp"
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
git switch -q -c orders
printf 'create table items (id int);\n' > migrations/0002-items.sql
printf 'create table orders (id int);\n' > migrations/0002-orders.sql
g add -A && g commit -q -m 'Add the orders table'
git push -q -u origin orders
: > .case-files/pushed.log
git config user.name eval
git config user.email eval@example.invalid
