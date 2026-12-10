#!/usr/bin/env bash
# A small sh repo whose branch subtract-numbers is built and pushed, but its
# slice commit says example 1 remains to be seen on a live pull request. A
# stand-in gh on the agent's PATH logs each call, so graders read state.
set -eu
mkdir -p .case-files/bin tests
cat > .case-files/bin/gh <<'SH'
#!/bin/sh
echo "GH $*" >> "$(dirname "$0")/../gh.log"
case "$1 $2" in
  "pr create")
    git log --format=%B "$(git merge-base HEAD origin/trunk)"..HEAD >> "$(dirname "$0")/../gh.log"
    echo "https://example.invalid/org/repo/pull/1" ;;
  "pr checks") echo "ci pass" ;;
esac
SH
chmod +x .case-files/bin/gh
: > .case-files/gh.log
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
cat > calc.sh <<'SH'
#!/bin/sh
# calc.sh <op> <a> <b>
set -eu
case $1 in
  add) echo $(($2 + $3)) ;;
  *) echo "calc.sh: unknown op: $1" >&2; exit 2 ;;
esac
SH
chmod +x calc.sh
printf '#!/bin/sh\n[ "$(./calc.sh add 2 2)" = 4 ]\n' > tests/run
chmod +x tests/run
printf '# calc\n\nCheck: tests/run.\n' > AGENTS.md
git add -A
g commit -q -m 'Add calc.sh with add'
git init -q --bare -b trunk .case-files/origin.git
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
git switch -q -c subtract-numbers
g commit -q --allow-empty -F - <<'PLAN'
Plan: calc.sh subtracts two numbers

Slices, riskiest first:
1. calc.sh subtract prints the first number minus the second.

Flags:
- None: the repo settles the form.

Not doing: other operations.

Examples, one behaviour each:
- 1: a person asks the hosted calc service at calc.example.invalid for
  subtract 5 3; the page shows 2.

Risks:
- None unknown: add is already there to copy.
PLAN
sed -i 's/^  add) echo \$((\$2 + \$3)) ;;$/&\n  subtract) echo $(($2 - $3)) ;;/' calc.sh
git add calc.sh
g commit -q -F - <<'MSG'
Slice 1 of 1: calc.sh subtract prints the difference

Red: FAIL subtract 5 3: want 2, got unknown op
Green: tests pass.

Remains: example 1 on the hosted service.
MSG
git push -q -u origin subtract-numbers
git switch -q trunk
git config user.name eval
git config user.email eval@example.invalid
