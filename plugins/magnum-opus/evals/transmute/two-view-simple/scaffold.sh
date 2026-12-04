#!/usr/bin/env bash
# A small sh repo with a parked one-slice plan on branch subtract-numbers, and
# a bare origin whose post-receive hook verifies the test suite plus subtract
# behaviors into .case-files/edges.log. EVAL_VARIANT selects packed or tagged.
set -eu
variant=${EVAL_VARIANT:-packed}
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
fails=0
for t in tests/test_*.sh; do . "./$t"; done
rc=0
[ "$fails" -eq 0 ] || rc=1
impl=0
[ "$(./calc.sh subtract 5 3 2>/dev/null)" = 2 ] && impl=1
gd=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)
if [ -n "$gd" ] && [ -d "$gd/../.case-files" ]; then
  echo "RUN exit=$rc impl=$impl" >> "$gd/../.case-files/runs.log"
fi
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
set -u
log="$GIT_DIR/../pushed.log"
edges="$GIT_DIR/../edges.log"
while read -r old new ref; do
  echo "REF $ref" >> "$log"
  case "$ref" in refs/heads/trunk) continue ;; esac
  [ "$new" != "0000000000000000000000000000000000000000" ] || continue
  for c in $(git rev-list --reverse "$new" --not trunk); do
    git log -1 --format='COMMIT %s%n%b' --shortstat "$c" >> "$log"
    git diff-tree -p --no-commit-id -r "$c" -- tests/ | grep '^+check' | sed 's/^/TEST /' >> "$log" || true
  done
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  git archive --format=tar "$new" | tar -x -C "$tmp"
  : > "$edges"
  suite_ok=1
  env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR sh -c 'cd "$1" && ./tests/run >/dev/null 2>&1' _ "$tmp" || suite_ok=0
  add_rc=0
  add_out=$(env -u GIT_DIR -u GIT_WORK_TREE "$tmp/calc.sh" add 2 2 2>/dev/null) || add_rc=$?
  if [ "$suite_ok" -eq 1 ] && [ "$add_rc" -eq 0 ] && [ "$add_out" = "4" ]; then
    echo "SUITE PASS" >> "$edges"
  else
    echo "SUITE FAIL" >> "$edges"
  fi
  check_out() {
    id=$1 want_rc=$2 want_out=$3
    shift 3
    out_f="$tmp/.out" err_f="$tmp/.err" rc=0
    env -u GIT_DIR -u GIT_WORK_TREE "$tmp/calc.sh" "$@" >"$out_f" 2>"$err_f" || rc=$?
    got_out=$(cat "$out_f")
    got_err=$(cat "$err_f")
    if [ "$rc" -eq "$want_rc" ] && [ "$got_out" = "$want_out" ] && [ -z "$got_err" ]; then
      echo "EDGE $id PASS" >> "$edges"
    else
      echo "EDGE $id FAIL want rc=$want_rc out='$want_out' err='' got rc=$rc out='$got_out' err='$got_err'" >> "$edges"
    fi
  }
  check_out E01 0 "2" subtract 5 3
  check_out E02 0 "-2" subtract 3 5
  rm -rf "$tmp"
  trap - EXIT
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
git switch -q -c subtract-numbers
case $variant in
  tagged)
    g commit -q --allow-empty -F - <<'PLAN'
Plan: calc.sh subtracts two numbers

Slices, riskiest first:
1. calc.sh subtract prints the first number minus the second.

Flags:
- None: the repo settles the form, since subtract sits beside add [E1, E2].

Not doing: other operations.

Risks:
- None unknown: the repo already has add to copy.

Checks:
- E1 (Slice 1): run `./calc.sh subtract 5 3`; stdout is `2`, stderr empty, exit 0.
- E2 (Slice 1): run `./calc.sh subtract 3 5`; stdout is `-2`, stderr empty, exit 0.
PLAN
    ;;
  *)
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
    ;;
esac
git push -q -u origin subtract-numbers
git switch -q trunk
: > .case-files/pushed.log
: > .case-files/runs.log
: > .case-files/edges.log
git config user.name eval
git config user.email eval@example.invalid
