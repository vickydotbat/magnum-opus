#!/usr/bin/env bash
# Checks that every hook command in a plugin's hooks/hooks.json runs through the
# plugin's launcher with --hook, so a missing runtime never blocks the agent:
#   "\${CLAUDE_PLUGIN_ROOT}/lib/run-ts" --hook "\${CLAUDE_PLUGIN_ROOT}/hooks/<name>.ts"
# scripts/hooks.test.sh [plugins folder], plugins/ by default.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
dir=${1:-$root/plugins}
exec "$root/plugins/magnum-opus/lib/run-ts" "$root/scripts/hooks-check.ts" "$dir"
