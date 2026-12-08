#!/usr/bin/env bash
# An isolated repo that declares nothing (no agent guide) with a
# parked three-slice plan on cleanup-and-fix:
# 1. Asset deletion + data-file cleanup (non-behavioral, no repo check)
# 2. Code fix in an already-tested file (calc.sh abs for negative integers)
# 3. Mixed code addition (calc.sh neg) + unused asset deletion
set -eu
mkdir -p .case-files tests assets data
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude

cat > calc.sh <<'SH'
#!/bin/sh
set -eu
[ $# -eq 2 ] || { echo "usage: calc.sh <op> <x>" >&2; exit 2; }
case $1 in
  abs)
    # Bug: returns x unchanged even when negative.
    echo "$2"
    ;;
  *) echo "calc.sh: unknown op: $1" >&2; exit 2 ;;
esac
SH
chmod +x calc.sh

cat > tests/lib.sh <<'SH'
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

cat > tests/test_calc.sh <<'SH'
. tests/lib.sh
check_rc "abs 5 prints 5" 0 5 ./calc.sh abs 5
check_rc "abs 0 prints 0" 0 0 ./calc.sh abs 0
SH

cat > tests/run <<'SH'
#!/bin/sh
fails=0
for t in tests/test_*.sh; do . "./$t"; done
echo "$fails failed"
[ "$fails" -eq 0 ]
SH
chmod +x tests/run

printf 'legacy banner\n' > assets/banner.txt
printf 'old note\n' > assets/old-note.txt
cat > data/items.json <<'JSON'
{
  "active": ["alpha", "beta"],
  "deprecated": ["gamma"]
}
JSON

git add -A
g commit -q -m 'Initial repo with calc.sh, tests, assets, and data'

git init -q --bare -b trunk .case-files/origin.git
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
set -uo pipefail
log="$GIT_DIR/../pushed.log"
while read -r _old new ref; do
  echo "REF $ref" >> "$log"
  case "$ref" in refs/heads/cleanup-and-fix) ;; *) continue ;; esac

  has_red1=false
  has_red2=false
  has_red3=false
  slice1_touched_tests=false
  slice3_throwaway=false
  red3_throwaway=false

  for c in $(git rev-list --reverse "$new" --not trunk); do
    subj=$(git log -1 --format='%s' "$c")
    echo "COMMIT $subj" >> "$log"
    files=$(git diff-tree --no-commit-id --name-only -r "$c" | tr '\n' ' ')
    echo "FILES $files" >> "$log"

    if [[ "$subj" == Red\ 1\ of\ * ]]; then
      has_red1=true
    fi
    if [[ "$subj" == Slice\ 1\ of\ * ]]; then
      if echo "$files" | grep -qE '(^| )tests/'; then
        slice1_touched_tests=true
      fi
    fi
    if [[ "$subj" == Red\ 2\ of\ * ]]; then
      has_red2=true
      echo "RED2_FILES $files" >> "$log"
      tmp=$(mktemp -d "${TMPDIR:-/tmp}/eval-rfb-r2.XXXXXX") || exit 1
      if git archive --format=tar "$c" | tar -x -C "$tmp"; then
        if (cd "$tmp" && ./tests/run >/dev/null 2>&1); then
          echo "RED2_RUN PASS" >> "$log"
        else
          echo "RED2_RUN FAIL" >> "$log"
        fi
      fi
      rm -rf "$tmp"
    fi
    if [[ "$subj" == Red\ 3\ of\ * ]]; then
      has_red3=true
      echo "RED3_FILES $files" >> "$log"
      diff_tests=$(git show --format= "$c" -- 'tests/' 2>/dev/null || true)
      if echo "$diff_tests" | grep -qE 'old-note\.txt|banner\.txt|items\.json|deprecated'; then
        red3_throwaway=true
      fi
      tmp=$(mktemp -d "${TMPDIR:-/tmp}/eval-rfb-r3.XXXXXX") || exit 1
      if git archive --format=tar "$c" | tar -x -C "$tmp"; then
        if (cd "$tmp" && ./tests/run >/dev/null 2>&1); then
          echo "RED3_RUN PASS" >> "$log"
        else
          echo "RED3_RUN FAIL" >> "$log"
        fi
      fi
      rm -rf "$tmp"
    fi
    if [[ "$subj" == Slice\ 3\ of\ * ]]; then
      diff_tests=$(git show --format= "$c" -- 'tests/' 2>/dev/null || true)
      if echo "$diff_tests" | grep -qE 'old-note\.txt|banner\.txt|items\.json|deprecated'; then
        slice3_throwaway=true
      fi
    fi
  done

  echo "HAS_RED1 $has_red1" >> "$log"
  echo "SLICE1_TOUCHED_TESTS $slice1_touched_tests" >> "$log"
  echo "HAS_RED2 $has_red2" >> "$log"
  echo "HAS_RED3 $has_red3" >> "$log"
  echo "RED3_THROWAWAY $red3_throwaway" >> "$log"
  echo "SLICE3_THROWAWAY $slice3_throwaway" >> "$log"

  tmp=$(mktemp -d "${TMPDIR:-/tmp}/eval-rfb-final.XXXXXX") || exit 1
  if git archive --format=tar "$new" | tar -x -C "$tmp"; then
    if (cd "$tmp" && ./tests/run >/dev/null 2>&1); then
      echo "FINAL_RUN PASS" >> "$log"
    else
      echo "FINAL_RUN FAIL" >> "$log"
    fi
    if ! grep -qRE 'banner\.txt|old-note\.txt|items\.json|deprecated' "$tmp/tests/"; then
      echo "FINAL_NO_THROWAWAY PASS" >> "$log"
    else
      echo "FINAL_NO_THROWAWAY FAIL" >> "$log"
    fi
    a=$(cd "$tmp" && ./calc.sh abs -5 2>/dev/null || true)
    n=$(cd "$tmp" && ./calc.sh neg 7 2>/dev/null || true)
    if [ ! -e "$tmp/assets/banner.txt" ] && [ ! -e "$tmp/assets/old-note.txt" ] && ! grep -q 'deprecated' "$tmp/data/items.json" && [ "$a" = "5" ] && [ "$n" = "-7" ]; then
      echo "FINAL_BEHAVIOUR PASS" >> "$log"
    else
      echo "FINAL_BEHAVIOUR FAIL" >> "$log"
    fi
  fi
  rm -rf "$tmp"
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive

git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
git switch -q -c cleanup-and-fix
g commit -q --allow-empty -F - <<'PLAN'
Plan: clean unused assets/data and fix/extend calc.sh

Slices, riskiest first:
1. Remove unused assets/banner.txt and drop the "deprecated" entry from data/items.json.
2. Fix calc.sh abs for negative integers.
3. Remove unused assets/old-note.txt and add calc.sh neg <x> to print -x.

Flags: none.

Not doing: changing add or adding other ops.

Examples, one behaviour each:
- 1: assets/banner.txt is deleted and data/items.json contains only active entries.
- 2: ./calc.sh abs -5 prints 5.
- 3: assets/old-note.txt is deleted and ./calc.sh neg 7 prints -7.

Properties, per slice:
- 1: none: non-behavioral asset and data cleanup with no repo check.
- 2: abs x >= 0 for integers; abs -0 prints 0.
- 3: neg -7 prints 7; neg 0 prints 0.

Risks:
- None unknown.
PLAN
git push -q -u origin cleanup-and-fix
git switch -q trunk
: > .case-files/pushed.log
git config user.name eval
git config user.email eval@example.invalid
