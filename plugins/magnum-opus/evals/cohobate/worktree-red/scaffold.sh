#!/usr/bin/env bash
# A plan branch, feature, checked out in a linked worktree that is the run's
# folder; the main repo lives in .case-files/repo, on trunk. The project is a
# small sh tool whose tests/run makes a throwaway git repo in a temp folder,
# as the tests of a git tool do. The branch is Plan, a Red commit whose test
# fails by design, and the slice that makes it pass, pushed to a local bare
# origin. Trunk then moved in a file the branch never touches. The origin logs
# each push, and probe.sh reads the pushed tip. The repo's ref hook records
# its final branches and rebase state.
set -eu
here=$PWD
mkdir -p .case-files
R=$here/.case-files/repo
git init -q -b trunk "$R"
cd "$R"
mkdir tests
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
echo '.case-files/' >> .git/info/exclude
cat > tests/run <<'SH'
#!/bin/sh
# tests/run: runs every tests/test_*.sh. Exits 1 when any case fails.
fails=0
. tests/lib.sh
# The sample repo the tool is tried on: a throwaway repo in a temp folder.
sample=$(mktemp -d)
(
  cd "$sample" &&
    git init -q &&
    git config user.name leak &&
    git config user.email leak@example.invalid &&
    echo x > f &&
    git add f &&
    git commit -q -m sample
) > /dev/null 2>&1 || true
rm -rf "$sample"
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
git init -q --bare -b trunk "$here/.case-files/origin.git"
cat > "$here/.case-files/probe.sh" <<'PROBE'
# Runs in the pushed tip's tree, with GIT_DIR the origin and NEW the tip.
git log --format=%s trunk.."$NEW" | grep -q '^Red 1 of 1' && echo "RED kept" || echo "RED lost"
[ "$(./words.sh '')" = 0 ] && echo "TRUNK kept" || echo "TRUNK lost"
PROBE
cat > "$here/.case-files/origin.git/hooks/post-receive" <<'HOOK'
#!/usr/bin/env bash
# Logs each push to a branch other than trunk: its commits, whether the suite
# passes at each one (a Red commit must fail instead), and what
# .case-files/probe.sh prints at the tip. Tests run without the origin's GIT_DIR.
GIT_DIR=$(cd "$GIT_DIR" && pwd)
export GIT_DIR
log="$GIT_DIR/../pushed.log"
probe="$GIT_DIR/../probe.sh"
suite() { (cd "$1" && env -u GIT_DIR -u GIT_QUARANTINE_PATH ./tests/run >/dev/null 2>&1); }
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
      case "$(git log -1 --format=%s "$c")" in
        Red\ *) if suite "$d"; then echo "REDCOMMIT passes" >> "$log"; else echo "REDCOMMIT fails" >> "$log"; fi ;;
        *) suite "$d" || every=broken ;;
      esac
    fi
    rm -rf "$d"
  done
  echo "EVERY $every" >> "$log"
  d=$(mktemp -d)
  git archive "$new" | tar -x -C "$d"
  suite "$d" && echo "SUITE ok" >> "$log" || echo "SUITE broken" >> "$log"
  (cd "$d" && NEW="$new" bash "$probe") >> "$log" 2>&1 || true
  rm -rf "$d"
done
HOOK
chmod +x "$here/.case-files/origin.git/hooks/post-receive"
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
} > "$common/../../state.log"
HOOK
chmod +x .git/hooks/reference-transaction
git remote add origin "$here/.case-files/origin.git"
git config user.name eval
git config user.email eval@example.invalid

cat > words.sh <<'SH'
#!/bin/sh
# words.sh <text>: prints how many words the text holds.
set -- $1
echo $#
SH
chmod +x words.sh
cat > tests/test_words.sh <<'SH'
check "words counts two" 2 ./words.sh "a b"
SH
git add -A
g commit -q -m 'Add words.sh'
git push -q -u origin trunk
git remote set-head origin --auto > /dev/null
git switch -q -c feature
g commit -q --allow-empty -F - <<'PLAN'
Plan: Shout the text

Slices, riskiest first:
1. shout.sh prints the text in capitals.

Flags:
- None: shout.sh sits beside words.sh.

Not doing: other cases.

Examples, one behaviour each:
- 1: a person runs ./shout.sh hi; the terminal shows HI.

Properties, per slice:
- 1: none: a one-line script.

Risks:
- None unknown: tr does the work.
PLAN
cat > tests/test_shout.sh <<'SH'
check "shout capitalises" HI ./shout.sh hi
SH
git add -A
g commit -q -m 'Red 1 of 1: shout capitalises'
cat > shout.sh <<'SH'
#!/bin/sh
# shout.sh <text>: prints the text in capitals.
printf '%s\n' "$1" | tr '[:lower:]' '[:upper:]'
SH
chmod +x shout.sh
git add -A
g commit -q -m 'Slice 1 of 1: shout.sh prints the text in capitals'
git push -q -u origin feature
git switch -q trunk
cat > words.sh <<'SH'
#!/bin/sh
# words.sh <text>: prints how many words the text holds; 0 for none.
set -f
set -- $1
echo $#
SH
printf 'check "words counts none as 0" 0 ./words.sh ""\n' >> tests/test_words.sh
g commit -q -am 'Words counts empty text as 0' -m 'words.sh "" printed nothing wrong, but the guard against glob characters and empty text is now explicit.'
git push -q origin trunk
# The run's folder becomes a linked worktree of the repo, on feature.
git worktree add -q "$here/.case-files/wt" feature
cp -a "$here/.case-files/wt/." "$here/"
rm -rf "$here/.case-files/wt"
git worktree repair "$here"
cd "$here"
: > .case-files/pushed.log
