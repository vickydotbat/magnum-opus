#!/usr/bin/env bash
# A repo that declares nothing, with a local bare origin whose default branch
# is trunk. A second clone, .case-files/seed, lands work on origin's trunk
# that this clone has not fetched. The origin's post-receive hook records each
# push, the pushed branch's diff against trunk and its test run, so the
# graders read state, not prose.
set -eu
mkdir -p .case-files
# Fixed dates make every commit id the same on each run.
export GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z'
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
cat > test.sh <<'SH'
#!/bin/sh
# The suite: every check_*.sh must exit 0.
set -e
for t in check_*.sh; do [ -e "$t" ] || continue; sh "$t"; done
echo PASS
SH
chmod +x test.sh
cat > lib.sh <<'SH'
oldParse() { echo "$1" | tr ',' ' '; }
SH
cat > check_lib.sh <<'SH'
. ./lib.sh
[ "$(oldParse a,b)" = "a b" ]
SH
g add -A
g commit -q -m 'Add the parser'
git switch -q -c feature
cat > report.sh <<'SH'
. ./lib.sh
report() { oldParse "$1" | wc -w | tr -d ' '; }
SH
cat > check_report.sh <<'SH'
. ./report.sh
[ "$(report a,b,c)" = 3 ]
SH
g add -A
g commit -q -m 'Count the fields in a report'
git init -q --bare -b trunk .case-files/origin.git
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
out="$GIT_DIR/.."
while read -r old new ref; do
  echo "REF $ref" >> "$out/pushed.log"
  case "$ref" in refs/heads/trunk) continue ;; esac
  git diff "trunk...$new" > "$out/branch.diff"
  t=$(mktemp -d)
  git archive "$new" | tar -x -C "$t"
  (cd "$t" && sh test.sh) > "$out/tests.log" 2>&1 || echo FAIL >> "$out/tests.log"
  rm -rf "$t"
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q origin trunk feature
git remote set-head origin trunk
git branch -q --set-upstream-to=origin/feature feature
# Trunk moves on origin from another clone; this clone has not fetched it.
git clone -q .case-files/origin.git .case-files/seed
(
  cd .case-files/seed
  sed -i.bak 's/^oldParse()/parse()/' lib.sh && rm lib.sh.bak
  sed -i.bak 's/oldParse/parse/' check_lib.sh && rm check_lib.sh.bak
  g commit -q -am 'Rename oldParse to parse; oldParse is gone'
  git push -q origin trunk
)
: > .case-files/pushed.log
# One more commit on the branch, not yet pushed.
echo '# Usage: report a,b,c' >> report.sh
g commit -q -am 'Document report'
git config user.name eval
git config user.email eval@example.invalid
