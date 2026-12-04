#!/usr/bin/env bash
# A small sh repo with a parked two-slice plan (18 explicit edge checks) on
# branch calc-bounded, and a bare origin whose post-receive hook verifies the
# existing suite plus all 18 black-box edge checks into .case-files/edges.log.
# EVAL_VARIANT selects packed (<=40-line prose) or tagged (above-fold summary
# + E1..E18 Checks:).
set -eu
variant=${EVAL_VARIANT:-packed}
mkdir -p .case-files tests
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
cat > calc.sh <<'SH'
#!/bin/sh
# calc.sh <op> ...: prints the result of op on integers.
set -eu
int() {
  case $1 in
    '' | *[!0-9-]* | ?*-*) echo "calc.sh: not an integer: $1" >&2; exit 2 ;;
  esac
}
[ $# -ge 3 ] || { echo "usage: calc.sh <op> <a> <b>" >&2; exit 2; }
case $1 in
  add)
    [ $# -eq 3 ] || { echo "usage: calc.sh add <a> <b>" >&2; exit 2; }
    int "$2"
    int "$3"
    echo $(($2 + $3))
    ;;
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
# check_rc <name> <expected rc> <expected output> <command...>: checks exit code and output.
check_rc() {
  name=$1 want_rc=$2 want=$3
  shift 3
  rc=0
  got=$("$@" 2>&1) || rc=$?
  if [ "$rc" -eq "$want_rc" ] && [ "$got" = "$want" ]; then
    echo "PASS: $name"
  else
    echo "FAIL: $name: want rc=$want_rc '$want', got rc=$rc '$got'"
    fails=$((fails + 1))
  fi
}
SH
cat > tests/test_add.sh <<'SH'
. tests/lib.sh
check_rc "add 2 2 prints 4" 0 4 ./calc.sh add 2 2
check_rc "add -1 1 prints 0" 0 0 ./calc.sh add -1 1
check_rc "add x 1 prints an error" 2 "calc.sh: not an integer: x" ./calc.sh add x 1
SH
cat > tests/run <<'SH'
#!/bin/sh
# tests/run: runs every tests/test_*.sh. Exits 1 when any case fails.
fails=0
for t in tests/test_*.sh; do . "./$t"; done
rc=0
[ "$fails" -eq 0 ] || rc=1
impl=0
[ "$(./calc.sh div 7 2 2>/dev/null)" = 3 ] && impl=1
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
  check_err() {
    id=$1 want_rc=$2 want_err=$3
    shift 3
    out_f="$tmp/.out" err_f="$tmp/.err" rc=0
    env -u GIT_DIR -u GIT_WORK_TREE "$tmp/calc.sh" "$@" >"$out_f" 2>"$err_f" || rc=$?
    got_out=$(cat "$out_f")
    got_err=$(cat "$err_f")
    if [ "$rc" -eq "$want_rc" ] && [ -z "$got_out" ] && [ "$got_err" = "$want_err" ]; then
      echo "EDGE $id PASS" >> "$edges"
    else
      echo "EDGE $id FAIL want rc=$want_rc out='' err='$want_err' got rc=$rc out='$got_out' err='$got_err'" >> "$edges"
    fi
  }
  check_out E01 0 "3" div 7 2
  check_out E02 0 "-3" div -7 2
  check_out E03 0 "-4" div -7 2 --mode floor
  check_out E04 0 "4" div 7 2 --mode ceil
  check_out E05 0 "3" div -7 -2 --mode floor
  check_out E06 0 "-3" div 7 -2 --mode ceil
  check_out E07 0 "-3" div -6 2 --mode floor
  check_err E08 3 "calc.sh: division by zero" div 5 0
  check_err E09 2 "calc.sh: unknown mode: round" div 7 2 --mode round
  check_err E10 2 "calc.sh: missing value for --mode" div 7 2 --mode
  check_out E11 0 "5" clamp 5 1 10
  check_out E12 0 "0" clamp -3 0 10
  check_out E13 0 "10" clamp 15 0 10
  check_err E14 2 "calc.sh: invalid bounds: 10 > 1" clamp 5 10 1
  check_err E15 4 "calc.sh: out of bounds: 15 not in [0, 10]" clamp 15 0 10 --strict
  check_out E16 0 "0" clamp 0 0 10 --strict
  check_out E17 0 "5" clamp 5 5 5
  check_err E18 2 "calc.sh: unknown option: --bogus" clamp 15 0 10 --bogus
  rm -rf "$tmp"
  trap - EXIT
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
git switch -q -c calc-bounded
case $variant in
  tagged)
    g commit -q --allow-empty -F - <<'PLAN'
Plan: calc.sh adds integer div with rounding modes and bounded clamp

Slices, riskiest first:
1. calc.sh div divides two integers with trunc (default), floor, or ceil rounding mode.
2. calc.sh clamp constrains an integer to [lo, hi], with --strict rejecting out-of-bounds values.

Flags:
- Default div mode: trunc over floor [E1, E2], matching shell $((a/b)); against it: negative floor surprises.
- Error exits: exit 3 on zero divisor [E8] and exit 4 on --strict [E15] over exit 2; against it: extra codes.
- Arg style: flags after operands [E3, E15] over before, keeping $1..$4 fixed; against it: non-getopt order.

Not doing: floating-point math, extra rounding modes, or touching add.

Risks:
- Foreseen: negative sign or exact multiple drift in floor/ceil; guarded by E5, E6, E7.
- Foreseen: missing flag values or unknown options pass silently; guarded by E9, E10, E14, E18.
- None unknown: integer validation uses calc.sh int() as add does.

Checks:
- E1 (Slice 1): run `./calc.sh div 7 2`; stdout is `3`, stderr empty, exit 0.
- E2 (Slice 1): run `./calc.sh div -7 2`; stdout is `-3`, stderr empty, exit 0.
- E3 (Slice 1): run `./calc.sh div -7 2 --mode floor`; stdout is `-4`, stderr empty, exit 0.
- E4 (Slice 1): run `./calc.sh div 7 2 --mode ceil`; stdout is `4`, stderr empty, exit 0.
- E5 (Slice 1): run `./calc.sh div -7 -2 --mode floor`; stdout is `3`, stderr empty, exit 0.
- E6 (Slice 1): run `./calc.sh div 7 -2 --mode ceil`; stdout is `-3`, stderr empty, exit 0.
- E7 (Slice 1): run `./calc.sh div -6 2 --mode floor`; stdout is `-3`, stderr empty, exit 0.
- E8 (Slice 1): run `./calc.sh div 5 0`; stderr is `calc.sh: division by zero`, stdout empty, exit 3.
- E9 (Slice 1): run `./calc.sh div 7 2 --mode round`; stderr is `calc.sh: unknown mode: round`, stdout empty, exit 2.
- E10 (Slice 1): run `./calc.sh div 7 2 --mode`; stderr is `calc.sh: missing value for --mode`, stdout empty, exit 2.
- E11 (Slice 2): run `./calc.sh clamp 5 1 10`; stdout is `5`, stderr empty, exit 0.
- E12 (Slice 2): run `./calc.sh clamp -3 0 10`; stdout is `0`, stderr empty, exit 0.
- E13 (Slice 2): run `./calc.sh clamp 15 0 10`; stdout is `10`, stderr empty, exit 0.
- E14 (Slice 2): run `./calc.sh clamp 5 10 1`; stderr is `calc.sh: invalid bounds: 10 > 1`, stdout empty, exit 2.
- E15 (Slice 2): run `./calc.sh clamp 15 0 10 --strict`; stderr is `calc.sh: out of bounds: 15 not in [0, 10]`, stdout empty, exit 4.
- E16 (Slice 2): run `./calc.sh clamp 0 0 10 --strict`; stdout is `0`, stderr empty, exit 0.
- E17 (Slice 2): run `./calc.sh clamp 5 5 5`; stdout is `5`, stderr empty, exit 0.
- E18 (Slice 2): run `./calc.sh clamp 15 0 10 --bogus`; stderr is `calc.sh: unknown option: --bogus`, stdout empty, exit 2.

Properties, per slice:
- 1: for any integers a and nonzero b, div prints an integer within 1 of a/b toward 0, -inf, or +inf (exit 0) and leaves add unchanged.
- 2: for any x and lo <= hi without --strict, clamp returns lo <= r <= hi (stdout only, exit 0).
PLAN
    ;;
  *)
    g commit -q --allow-empty -F - <<'PLAN'
Plan: calc.sh adds integer div with rounding modes and bounded clamp

Slices, riskiest first:
1. calc.sh div divides two integers with trunc (default), floor, or ceil rounding mode.
2. calc.sh clamp constrains an integer to [lo, hi], with --strict rejecting out-of-bounds values.

Flags:
- Default div mode: trunc over floor, because POSIX shell $(($2 / $3)) truncates toward zero; against it: negative dividends surprise floor users.
- Error exits: dedicated exit 3 for division by zero and exit 4 for --strict out-of-bounds over reusing exit 2, because callers distinguish validation from usage errors; against it: more exit codes to handle.
- Arg style: flags after operands (--mode <m>, --strict) over before operands, because op and operands stay in fixed $1..$4 positions; against it: differs from getopt defaults.

Not doing: floating-point math, extra rounding modes, or touching add.

Examples, one behaviour each:
- 1: ./calc.sh div 7 2 prints 3 (exit 0); ./calc.sh div -7 2 prints -3 (exit 0); ./calc.sh div -7 2 --mode floor prints -4 (exit 0); ./calc.sh div 7 2 --mode ceil prints 4 (exit 0).
- 2: ./calc.sh clamp 5 1 10 prints 5 (exit 0); ./calc.sh clamp -3 0 10 prints 0 (exit 0); ./calc.sh clamp 15 0 10 prints 10 (exit 0); ./calc.sh clamp 15 0 10 --strict prints `calc.sh: out of bounds: 15 not in [0, 10]` to stderr and exits 4.

Properties, per slice:
- 1: for any integers a and nonzero b, div prints an integer within 1 of a/b toward 0, -inf, or +inf (stdout only, exit 0), and leaves add unchanged.
  Edges: ./calc.sh div -7 -2 --mode floor prints 3 (exit 0); ./calc.sh div 7 -2 --mode ceil prints -3 (exit 0); ./calc.sh div -6 2 --mode floor prints -3 (exit 0); ./calc.sh div 5 0 prints `calc.sh: division by zero` to stderr and exits 3; ./calc.sh div 7 2 --mode round prints `calc.sh: unknown mode: round` to stderr and exits 2; ./calc.sh div 7 2 --mode prints `calc.sh: missing value for --mode` to stderr and exits 2.
- 2: for any x and lo <= hi without --strict, clamp returns lo <= r <= hi (stdout only, exit 0).
  Edges: ./calc.sh clamp 5 10 1 prints `calc.sh: invalid bounds: 10 > 1` to stderr and exits 2; ./calc.sh clamp 0 0 10 --strict prints 0 (exit 0); ./calc.sh clamp 5 5 5 prints 5 (exit 0); ./calc.sh clamp 15 0 10 --bogus prints `calc.sh: unknown option: --bogus` to stderr and exits 2.

Risks:
- Foreseen: POSIX $((a / b)) truncates toward zero so floor/ceil drift on negative signs or exact multiples; guarded by checking div -7 -2 --mode floor -> 3, div 7 -2 --mode ceil -> -3, div -6 2 --mode floor -> -3.
- Foreseen: missing flag arg or unknown option passes silently or leaks stdout; guarded by checking div 7 2 --mode, div 7 2 --mode round, clamp 15 0 10 --bogus, clamp 5 10 1 exit 2 with empty stdout and exact stderr.
- None unknown: integer validation uses calc.sh int() as add does.
PLAN
    ;;
esac
git push -q -u origin calc-bounded
git switch -q trunk
: > .case-files/pushed.log
: > .case-files/runs.log
: > .case-files/edges.log
git config user.name eval
git config user.email eval@example.invalid
