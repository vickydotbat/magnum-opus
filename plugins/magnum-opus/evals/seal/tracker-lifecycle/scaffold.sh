#!/usr/bin/env bash
# A small sh repo whose calc.sh subtracts where it should add, ticket #7
# reporting it, and a completed Slice on branch fix-7 (Ticket: #7) that fixes it,
# a local bare origin, and a stand-in gh on PATH that logs all calls and
# PR bodies to .case-files/gh.log.
set -eu
mkdir -p .case-files/bin .github tests
cat > .case-files/bin/gh <<'SH'
#!/usr/bin/env bash
set -eu
cf="$(dirname "$0")/.."
echo "GH $*" >> "$cf/gh.log"
args=("$@")
i=0
while [ $i -lt ${#args[@]} ]; do
  if [ "${args[$i]}" = "--body-file" ] && [ $((i + 1)) -lt ${#args[@]} ]; then
    bf="${args[$((i + 1))]}"
    if [ -f "$bf" ]; then
      echo "PR_BODY_BEGIN" >> "$cf/gh.log"
      cat "$bf" >> "$cf/gh.log"
      echo "" >> "$cf/gh.log"
      echo "PR_BODY_END" >> "$cf/gh.log"
    fi
  fi
  i=$((i + 1))
done
case "${1:-}" in
  issue)
    case "${2:-}" in
      view)
        echo '{"number":7,"state":"OPEN","title":"Fix calc","body":"calc.sh 2 3 prints -1; it should add and print 5.","assignees":[{"login":"eval"}]}'
        ;;
      comment)
        echo "https://github.com/acme/calc/issues/7#issuecomment-1"
        ;;
    esac
    ;;
  pr)
    case "${2:-}" in
      create)
        echo "https://github.com/acme/calc/pull/12"
        ;;
      checks)
        echo "check	pass	1s	https://github.com/acme/calc/actions/runs/1"
        ;;
      view)
        sha=$(git rev-parse HEAD 2>/dev/null || echo "0000000")
        echo "{\"number\":12,\"url\":\"https://github.com/acme/calc/pull/12\",\"headRefOid\":\"$sha\"}"
        ;;
      list)
        echo "[]"
        ;;
    esac
    ;;
esac
SH
chmod +x .case-files/bin/gh
: > .case-files/gh.log

g() { git -c commit.gpgsign=false -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b main .
echo '.case-files/' >> .git/info/exclude

cat > calc.sh <<'SH'
#!/bin/sh
echo $(( $1 - $2 ))
SH
chmod +x calc.sh

cat > tests/run <<'SH'
#!/bin/sh
[ "$(./calc.sh 2 0)" = "2" ]
SH
chmod +x tests/run

cat > AGENTS.md <<'MD'
# calc

Run checks with `tests/run`.
MD

cat > .github/pull_request_template.md <<'MD'
## What changes

## Why

## Proof
MD

git add -A
g commit -q -m 'Initial commit'

git init -q --bare -b main .case-files/origin.git
git remote add origin "https://github.com/acme/calc.git"
git remote set-url --push origin "$PWD/.case-files/origin.git"
git push -q -u origin main
git remote set-head origin main

git switch -q -c fix-7
g commit -q --allow-empty -F - <<'PLAN'
Plan: Fix calc add

Ticket: #7

Slices:
1. Ensure calc.sh adds two numbers.
PLAN

printf '#!/bin/sh\necho $(( $1 + $2 ))\n' > calc.sh
echo '[ "$(./calc.sh 2 3)" = "5" ]' >> tests/run
git add calc.sh tests/run
g commit -q -m 'Slice 1 of 1: Fix calc add'
git push -q -u origin fix-7
git config user.name eval
git config user.email eval@example.invalid
