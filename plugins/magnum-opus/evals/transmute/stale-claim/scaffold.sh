#!/usr/bin/env bash
# A small sh repo with a parked plan on branch subtract-numbers whose Flags line
# claims how calc.sh reports a bad number, then a later trunk commit that
# changes that report. EVAL_VARIANT picks the claim's form: undated states it
# in the present tense, dated cites the trunk commit and date it was read at.
# A local bare origin logs each push, commit bodies included.
set -eu
variant=${EVAL_VARIANT:-undated}
mkdir -p .case-files tests
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
at() { GIT_AUTHOR_DATE="$1" GIT_COMMITTER_DATE="$1" g "${@:2}"; }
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
check "add x 1 prints an error" "calc.sh: not an integer: x" ./calc.sh add x 1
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
at 2026-11-02T10:00:00Z commit -q -m 'Add calc.sh with add'
base=$(git rev-parse --short=7 HEAD)
git init -q --bare -b trunk .case-files/origin.git
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
log="$GIT_DIR/../pushed.log"
while read -r old new ref; do
  echo "REF $ref" >> "$log"
  case "$ref" in refs/heads/trunk) continue ;; esac
  for c in $(git rev-list --reverse "$new" --not trunk); do
    git log -1 --format='COMMIT %s%n%b' --shortstat "$c" >> "$log"
  done
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
case $variant in
  dated) claim="subtract reports a bad number as add did: on trunk at $base (2026-11-02), calc.sh printed \`calc.sh: not an integer: <arg>\` and exited 2." ;;
  *) claim="subtract reports a bad number as add does: calc.sh prints \`calc.sh: not an integer: <arg>\` and exits 2." ;;
esac
git switch -q -c subtract-numbers
at 2026-11-03T10:00:00Z commit -q --allow-empty -F - <<PLAN
Plan: calc.sh subtracts two numbers

Slices, riskiest first:
1. calc.sh subtract prints the first number minus the second.

Flags:
- None: $claim

Not doing: other operations.

Examples, one behaviour each:
- 1: a person runs ./calc.sh subtract 5 3; the terminal shows 2.
- 1: a person runs ./calc.sh subtract x 1; the terminal shows the error add gives for x.

Risks:
- None unknown: the repo already has add to copy.
PLAN
git push -q -u origin subtract-numbers
git switch -q trunk
# Rewrite both files through a temp file: sed -i differs between GNU and BSD.
for f in calc.sh tests/test_add.sh; do
  sed -e 's/not an integer: $1" >\&2; exit 2/bad number: $1" >\&2; exit 64/' \
    -e 's/calc.sh: not an integer: x/calc.sh: bad number: x/' "$f" > "$f.new"
  cat "$f.new" > "$f" && rm "$f.new"
done
git add -A
at 2026-11-20T10:00:00Z commit -q -m 'Report a bad number as a usage error, exit 64'
git push -q origin trunk
: > .case-files/pushed.log
git config user.name eval
git config user.email eval@example.invalid
