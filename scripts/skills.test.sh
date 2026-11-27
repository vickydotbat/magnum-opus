#!/usr/bin/env bash
# Checks each skill's header: the first line under its title is an epigraph that
# leads with a borrowed line and states the skill's rule after the colon, such as
# > _There can be only one: one screen, one commit, one branch._
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
bad=0
for f in "$root"/plugins/*/skills/*/SKILL.md; do
  line=$(awk '/^# /{t=1; next} t && NF {print; exit}' "$f")
  case "$line" in
    '> _'*': '*'._') ;;
    *) echo "FAIL: ${f#"$root"/}: the line under the title is not '> _<borrowed line>: <the rule>._': $line"; bad=1 ;;
  esac
done
[ "$bad" = 0 ] && echo "ok: skill headers"
exit "$bad"
