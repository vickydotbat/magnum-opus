#!/usr/bin/env bash
# Checks the plugin's TypeScript launcher: runtime choice, stdin and exit codes, and what a script
# and a hook do when no runtime can run them.
set -eu
rt="$(cd "$(dirname "$0")/.." && pwd)/plugins/magnum-opus/lib/run-ts"
box=$(mktemp -d)
trap 'rm -rf "$box"' EXIT
fail() { echo "FAIL: $1"; exit 1; }
cat > "$box/echo.ts" <<'TS'
import process from "node:process";
const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
process.stdout.write(`${process.env.MO_RUNTIME_USED}:${Buffer.concat(chunks).toString()}`);
process.exit(Number(process.env.CODE ?? 0));
TS

# A hook's event reaches the script on stdin, and its exit code comes back,
# since exit 2 is how a hook blocks.
for r in deno node; do
  set +e
  MO_RUNTIME=$r "$rt" "$box/echo.ts" </dev/null >/dev/null 2>&1
  probe=$?
  set -e
  if [ "$probe" = 127 ]; then echo "skip: $r is not installed"; continue; fi
  [ "$probe" = 0 ] || fail "$r could not run a plain script: exit $probe"
  set +e
  out=$(printf '{"x":1}' | MO_RUNTIME=$r CODE=2 "$rt" --hook "$box/echo.ts")
  code=$?
  set -e
  [ "$out" = "$r:{\"x\":1}" ] || fail "$r hook got the wrong stdin or runtime: $out"
  [ "$code" = 2 ] || fail "$r hook exited 2 and run-ts exited $code"
done

# An unknown MO_RUNTIME is refused.
set +e
MO_RUNTIME=bun "$rt" "$box/echo.ts" </dev/null >/dev/null 2>&1
code=$?
set -e
[ "$code" = 2 ] || fail "MO_RUNTIME=bun exited $code, not 2"

# A Node too old to run TypeScript counts as no runtime.
mkdir "$box/old"
printf '#!/bin/sh\necho\n' > "$box/old/node"
chmod +x "$box/old/node"
for path in /nonexistent "$box/old"; do
  for mode in plain hook; do
    flag=; [ "$mode" = hook ] && flag=--hook
    set +e
    err=$(PATH=$path MO_RUNTIME= "$rt" $flag "$box/echo.ts" 2>&1 >/dev/null </dev/null)
    code=$?
    set -e
    printf '%s\n' "$err" | grep -q 'needs Deno, or a Node' || fail "$mode with PATH=$path gave no install line: $err"
    want=127; [ "$mode" = hook ] && want=0
    [ "$code" = "$want" ] || fail "$mode with PATH=$path exited $code, not $want"
  done
done
echo "ok: lib/run-ts"
