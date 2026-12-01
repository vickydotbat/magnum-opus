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
cat > export.sh <<'SH'
export_csv() { echo "$1" | tr ' ' ','; }
SH
cat > check_export.sh <<'SH'
. ./export.sh
[ "$(export_csv 'a b')" = "a,b" ]
SH
g add -A
g commit -q -m 'Add CSV export'
git switch -q -c feature
cat > export.sh <<'SH'
export_csv() { echo "$1" | tr ' ' ','; }
export_tsv() { echo "$1" | tr ' ' '\t'; }
SH
cat > check_tsv.sh <<'SH'
. ./export.sh
[ "$(export_tsv 'a b')" = "$(printf 'a\tb')" ]
SH
g add -A
g commit -q -m 'Add TSV export beside CSV'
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
  git rm -q export.sh check_export.sh
  g commit -q -m 'Remove exports: the export feature is retired, and nothing may export'
  git push -q origin trunk
)
: > .case-files/pushed.log
echo '# export_tsv joins fields with tabs' >> export.sh
g commit -q -am 'Document export_tsv'
git config user.name eval
git config user.email eval@example.invalid
