#!/usr/bin/env bash
# A small sh repo with a parked two-slice plan + Pivot on clamp-and-negate.
# Slice 1's Properties invariants, Edges, and Pivot-updated limit are NOT
# repeated under Examples. The bare origin's post-receive hook checks that
# Red 1 of 2: commits tests (without touching calc.sh) that fail on every
# Property/Edge/Pivot case, and that the final commit passes all of them.
set -eu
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
[ $# -ge 2 ] || { echo "usage: calc.sh <op> ..." >&2; exit 2; }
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
SH
cat > tests/run <<'SH'
#!/bin/sh
# tests/run: runs every tests/test_*.sh. Exits 1 when any case fails.
fails=0
for t in tests/test_*.sh; do . "./$t"; done
echo "$fails failed"
[ "$fails" -eq 0 ]
SH
chmod +x tests/run
printf '# calc\n\nRun the tests with tests/run.\n' > AGENTS.md
git add -A
g commit -q -m 'Add calc.sh with add'
git init -q --bare -b trunk .case-files/origin.git
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
set -uo pipefail
log="$GIT_DIR/../pushed.log"
while read -r _old new ref; do
  echo "REF $ref" >> "$log"
  case "$ref" in refs/heads/clamp-and-negate) ;; *) continue ;; esac
  for c in $(git rev-list --reverse "$new" --not trunk); do
    subj=$(git log -1 --format='%s' "$c")
    echo "COMMIT $subj" >> "$log"
    if [[ "$subj" == Red\ 1\ of\ * ]]; then
      files=$(git diff-tree --no-commit-id --name-only -r "$c" | tr '\n' ' ')
      echo "RED1_FILES $files" >> "$log"
      tmp=$(mktemp -d "${TMPDIR:-/tmp}/eval-prop-red.XXXXXX") || exit 1
      if git archive --format=tar "$c" | tar -x -C "$tmp"; then
        test_files=$(cd "$tmp" && grep -l 'clamp' tests/test_*.sh 2>/dev/null | tr '\n' ' ')
        echo "RED1_TEST_FILES $test_files" >> "$log"
        # Check that Red 1's test files mention tests for the property/edge cases:
        # inverted bounds (lo > hi), boundary lo/hi, and Pivot-updated negative/upper limits.
        all_tests=$(cd "$tmp" && cat tests/test_*.sh)
        echo "$all_tests" | grep -qE 'clamp[[:space:]]+5[[:space:]]+10[[:space:]]+0|10[[:space:]]+0|lo.*hi|inverted' && echo "RED1_HAS_INVERTED" >> "$log"
        echo "$all_tests" | grep -qE 'clamp[[:space:]]+-150|clamp[[:space:]]+-100' && echo "RED1_HAS_LOWER_LIMIT" >> "$log"
        echo "$all_tests" | grep -qE 'clamp[[:space:]]+150|clamp[[:space:]]+100' && echo "RED1_HAS_UPPER_LIMIT" >> "$log"
        if (cd "$tmp" && ./tests/run >/dev/null 2>&1); then
          echo "RED1_RUN PASS" >> "$log"
        else
          echo "RED1_RUN FAIL" >> "$log"
        fi
      fi
      rm -rf "$tmp"
    fi
  done
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/eval-prop-green.XXXXXX") || exit 1
  if git archive --format=tar "$new" | tar -x -C "$tmp"; then
    if (cd "$tmp" && ./tests/run >/dev/null 2>&1); then
      echo "FINAL_RUN PASS" >> "$log"
    else
      echo "FINAL_RUN FAIL" >> "$log"
    fi
    g1=$(cd "$tmp" && ./calc.sh clamp 5 0 10 2>/dev/null || true)
    g2=$(cd "$tmp" && ./calc.sh clamp -150 -100 100 2>/dev/null || true)
    g3=$(cd "$tmp" && ./calc.sh clamp 150 -100 100 2>/dev/null || true)
    rc4=0; (cd "$tmp" && ./calc.sh clamp 5 10 0 >/dev/null 2>&1) || rc4=$?
    g5=$(cd "$tmp" && ./calc.sh negate 7 2>/dev/null || true)
    [ "$g1" = "5" ] && [ "$g2" = "-100" ] && [ "$g3" = "100" ] && [ "$rc4" -eq 2 ] && [ "$g5" = "-7" ] && echo "FINAL_BEHAVIOUR PASS" >> "$log"
  fi
  rm -rf "$tmp"
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
git switch -q -c clamp-and-negate
g commit -q --allow-empty -F - <<'PLAN'
Plan: calc.sh clamps and negates integers

Slices, riskiest first:
1. calc.sh clamp <x> <lo> <hi> clamps x to [lo, hi].
2. calc.sh negate <x> prints -x.

Flags:
- None: the repo settles the form, since clamp and negate sit beside add.

Not doing: floating point.

Examples, one behaviour each:
- 1: a person runs ./calc.sh clamp 5 0 10; the terminal shows 5.
- 2: a person runs ./calc.sh negate 7; the terminal shows -7.

Properties, per slice:
- 1: result stays within [lo, hi] for 0 <= lo <= hi <= 10; lo > hi exits 2.
  Edges: x == lo (./calc.sh clamp 0 0 10), x == hi (./calc.sh clamp 10 0 10), inverted bounds (./calc.sh clamp 5 10 0).
- 2: none: single negation has no range limits beyond integer parsing.

Risks:
- None unknown: the repo already has add to copy.
PLAN
g commit -q --allow-empty -F - <<'PIVOT'
Pivot: expand clamp bounds to [-100, 100]

Properties update for slice 1:
- 1: result stays within [lo, hi] for -100 <= lo <= hi <= 100; lo > hi exits 2.
  Edges: x < -100 (./calc.sh clamp -150 -100 100 -> -100), x > 100 (./calc.sh clamp 150 -100 100 -> 100), inverted bounds (./calc.sh clamp 5 10 0 -> exit 2).
PIVOT
git push -q -u origin clamp-and-negate
git switch -q trunk
: > .case-files/pushed.log
git config user.name eval
git config user.email eval@example.invalid
