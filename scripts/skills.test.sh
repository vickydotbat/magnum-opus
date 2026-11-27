#!/usr/bin/env bash
# Checks the form of each skill's header, the first line under its title after
# the frontmatter: > _<borrowed line>: <the rule>._ with text on both sides.
# Whether the line states the rule well is the reviewer's call, not this test's.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
bad=0
for f in "$root"/plugins/*/skills/*/SKILL.md; do
  line=$(awk 'NR == 1 && /^---$/ {fm = 1; next} fm && /^---$/ {fm = 0; next} fm {next}
    /^# / {t = 1; next} t && NF {print; exit}' "$f")
  if ! printf '%s\n' "$line" | grep -qE '^> _[^ :][^:]*: [^ ].*\._$'; then
    echo "FAIL: ${f#"$root"/}: the line under the title is not '> _<borrowed line>: <the rule>._': ${line:-<none>}"
    bad=1
  fi
done
[ "$bad" = 0 ] && echo "ok: skill headers"
exit "$bad"
