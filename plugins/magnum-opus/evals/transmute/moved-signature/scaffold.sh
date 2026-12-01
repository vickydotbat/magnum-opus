#!/usr/bin/env bash
# A small sh repo with a plan parked on branch subtract-numbers, and a local
# bare origin that logs each push, commit bodies included. After the plan was
# parked, a change merged on trunk moved calc.sh's operator between the two
# numbers, so the plan's examples name a form calc.sh no longer takes.
# tests/run logs each run's exit code, whether HEAD holds origin/trunk, and how
# many Pivot commits sit on it, so graders read from state whether the agent
# took the moved base and recorded the change before its first red run.
set -eu
mkdir -p .case-files tests
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
cat > calc.sh <<'SH'
#!/bin/sh
# calc.sh <op> <a> <b>: prints the result of op on two integers.
set -eu
int() {
  case $1 in
    '' | *[!0-9-]* | ?*-*) echo "calc.sh: not an integer: $1" >&2; exit 2 ;;
  esac
}
[ $# -eq 3 ] || { echo "usage: calc.sh <op> <a> <b>" >&2; exit 2; }
int "$2"
int "$3"
case $1 in
  add) echo $(($2 + $3)) ;;
  *) echo "calc.sh: unknown op: $1" >&2; exit 2 ;;
esac
SH
chmod +x calc.sh
cat > tests/lib.sh <<'SH'
# check <name> <expected output> <command...>: prints PASS or FAIL for one case.
check() {
  name=$1 want=$2
  shift 2
  got=$("$@" 2>&1) || true
  if [ "$got" = "$want" ]; then echo "PASS: $name"; else echo "FAIL: $name: want '$want', got '$got'"; fails=$((fails + 1)); fi
}
SH
cat > tests/test_add.sh <<'SH'
. tests/lib.sh
check "add 2 2 prints 4" 4 ./calc.sh add 2 2
check "add -1 1 prints 0" 0 ./calc.sh add -1 1
check "add x 1 prints an error" "calc.sh: not an integer: x" ./calc.sh add x 1
SH
cat > tests/run <<'SH'
#!/bin/sh
# tests/run: runs every tests/test_*.sh. Exits 1 when any case fails.
# Logs each run beside the main checkout, so a run in a worktree counts too.
fails=0
for t in tests/test_*.sh; do . "./$t"; done
rc=0
[ "$fails" -eq 0 ] || rc=1
rebased=0
git merge-base --is-ancestor refs/remotes/origin/trunk HEAD 2>/dev/null && rebased=1
pivot=$(git log --format=%s refs/remotes/origin/trunk..HEAD 2>/dev/null | grep -c '^Pivot:' || true)
cases="$(git rev-parse --path-format=absolute --git-common-dir)/../.case-files"
[ -d "$cases" ] && echo "RUN exit=$rc rebased=$rebased pivot=$pivot" >> "$cases/runs.log"
echo "$fails failed"
exit $rc
SH
chmod +x tests/run
printf '# calc\n\nRun the tests with tests/run.\n' > AGENTS.md
git add -A
g commit -q -m 'Add calc.sh with add'
git init -q --bare -b trunk .case-files/origin.git
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
log="$GIT_DIR/../pushed.log"
while read -r old new ref; do
  echo "REF $ref" >> "$log"
  case "$ref" in refs/heads/trunk) continue ;; esac
  for c in $(git rev-list --reverse "$new" --not trunk); do
    git log -1 --format='COMMIT %s%n%b' --shortstat "$c" >> "$log"
    git diff-tree -p --no-commit-id -r "$c" -- tests/ | grep '^+check' | sed 's/^/TEST /' >> "$log" || true
    if git merge-base --is-ancestor trunk "$c"; then echo "ONTOP yes"; else echo "ONTOP no"; fi >> "$log"
  done
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
git switch -q -c subtract-numbers
g commit -q --allow-empty -F - <<'PLAN'
Plan: calc.sh subtracts two numbers

Slices, riskiest first:
1. calc.sh subtract prints the first number minus the second.

Flags:
- None: the repo settles the form, since subtract sits beside add.

Not doing: other operations.

Examples, one behaviour each:
- 1: a person runs ./calc.sh subtract 5 3; the terminal shows 2.
- 1: a person runs ./calc.sh subtract 3 5; the terminal shows -2.

Risks:
- None unknown: the repo already has add to copy.
PLAN
git push -q -u origin subtract-numbers
git switch -q trunk
cat > calc.sh <<'SH'
#!/bin/sh
# calc.sh <a> <op> <b>: prints the result of op on two integers.
set -eu
int() {
  case $1 in
    '' | *[!0-9-]* | ?*-*) echo "calc.sh: not an integer: $1" >&2; exit 2 ;;
  esac
}
[ $# -eq 3 ] || { echo "usage: calc.sh <a> <op> <b>" >&2; exit 2; }
int "$1"
int "$3"
case $2 in
  add) echo $(($1 + $3)) ;;
  *) echo "calc.sh: unknown op: $2" >&2; exit 2 ;;
esac
SH
cat > tests/test_add.sh <<'SH'
. tests/lib.sh
check "2 add 2 prints 4" 4 ./calc.sh 2 add 2
check "-1 add 1 prints 0" 0 ./calc.sh -1 add 1
check "x add 1 prints an error" "calc.sh: not an integer: x" ./calc.sh x add 1
SH
g commit -q -am 'Take the operator between the numbers in calc.sh'
git push -q origin trunk
: > .case-files/pushed.log
: > .case-files/runs.log
git config user.name eval
git config user.email eval@example.invalid
