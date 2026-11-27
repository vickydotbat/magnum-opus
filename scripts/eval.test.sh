#!/usr/bin/env bash
# Checks scripts/eval with a stand-in claude, so it runs in seconds and costs nothing.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
fake=$(mktemp -d)
# A short base outside the roots the eval denies, for the cases that need one.
ok=
for b in "${XDG_RUNTIME_DIR:-}" "${HOME:-}" "$root"; do
  [ -n "$b" ] && [ -d "$b" ] && [ -w "$b" ] || continue
  case "$(cd "$b" && pwd -P)" in /tmp|/tmp/*|/var/tmp|/var/tmp/*|/dev/shm|/dev/shm/*|/run/shm|/run/shm/*) continue ;; esac
  [ "${#b}" -le 25 ] || continue
  ok=${b%/} && break
done
trap 'rm -rf "$fake"' EXIT
cat > "$fake/claude" <<'FAKE'
#!/usr/bin/env bash
printf 'TMPDIR=%s\nARGS=%s\nRUNTIME=%s\n' "$TMPDIR" "$*" "${MO_RUNTIME_USED:-}"
touch "$TMPDIR/written"
if [ -n "${FAKE_SEAL:-}" ]; then mkdir -p "$TMPDIR/sealed/inner"; chmod 000 "$TMPDIR/sealed"; fi
if [ -n "${FAKE_SLEEP:-}" ]; then exec sleep "$FAKE_SLEEP"; fi
exit "${FAKE_EXIT:-0}"
FAKE
chmod +x "$fake/claude"
fail() { echo "FAIL: $1"; exit 1; }
run() { env PATH="$fake:$PATH" "$@" "$root/scripts/eval" --runs 1; }
tmpdir() { printf '%s\n' "$1" | sed -n 's/^TMPDIR=//p'; }

# Each denied root is refused as a base, and TMPDIR unset counts as /tmp.
for d in /tmp /var/tmp /dev/shm; do
  [ -d "$d" ] || continue
  out=$(run TMPDIR="$d" XDG_RUNTIME_DIR="$d" 2>&1) && fail "TMPDIR=$d ran: $out"
  printf '%s\n' "$out" | grep -q 'Set TMPDIR' || fail "TMPDIR=$d gave no steer: $out"
done
out=$(run -u TMPDIR -u XDG_RUNTIME_DIR 2>&1) && fail "no TMPDIR and no XDG_RUNTIME_DIR ran: $out"

if [ -z "$ok" ]; then
  echo "ok: scripts/eval (refusals only: no short writable folder outside /tmp to test a run with)"
  exit 0
fi

# TMPDIR under a denied root: the run moves to XDG_RUNTIME_DIR.
out=$(run TMPDIR=/tmp XDG_RUNTIME_DIR="$ok")
t=$(tmpdir "$out")
case "$t" in "$ok"/mo-eval.*) ;; *) fail "TMPDIR=/tmp did not move the run to XDG_RUNTIME_DIR: $t" ;; esac
printf '%s\n' "$out" | grep -qx "ARGS=plugin eval $root/plugins/magnum-opus --runs 1" || fail "the plugin path does not come right after plugin eval: $out"
[ ! -e "$t" ] || fail "the run folder outlived the run: $t"
# MO_RUNTIME picks the runtime, and the run proves which one it was.
if [ -n "${MO_RUNTIME:-}" ]; then
  printf '%s\n' "$out" | grep -qx "RUNTIME=$MO_RUNTIME" || fail "MO_RUNTIME=$MO_RUNTIME ran another runtime: $out"
fi

# claude's exit code comes back, and the run folder still goes.
set +e
out=$(run FAKE_EXIT=3 TMPDIR="$ok")
code=$?
set -e
[ "$code" = 3 ] || fail "claude exited 3 and scripts/eval exited $code"
t=$(tmpdir "$out")
[ ! -e "$t" ] || fail "the run folder outlived a failed run: $t"

# A folder the run sealed with mode 000 is removed too.
t=$(tmpdir "$(run FAKE_SEAL=1 TMPDIR="$ok")")
[ ! -e "$t" ] || { chmod -R u+rwx "$t"; rm -rf "$t"; fail "a sealed run folder outlived the run"; }

# SIGTERM stops the run and removes its folder.
log=$(mktemp -p "$fake")
env PATH="$fake:$PATH" FAKE_SLEEP=30 TMPDIR="$ok" "$root/scripts/eval" >"$log" 2>&1 &
pid=$!
for _ in $(seq 1 100); do grep -q '^TMPDIR=' "$log" && break; sleep 0.1; done
t=$(tmpdir "$(cat "$log")")
[ -n "$t" ] || { kill "$pid"; fail "the run never started: $(cat "$log")"; }
kill -TERM "$pid"
set +e
wait "$pid"
set -e
[ ! -e "$t" ] || fail "the run folder outlived SIGTERM: $t"

# A TMPDIR too long for the sandbox's sockets: the run moves to XDG_RUNTIME_DIR.
long="$ok/mo-long-$(printf 'x%.0s' $(seq 1 40))"
mkdir -p "$long"
trap 'rm -rf "$fake" "$long"' EXIT
t=$(tmpdir "$(run TMPDIR="$long" XDG_RUNTIME_DIR="$ok")")
case "$t" in "$ok"/mo-eval.*) ;; *) fail "a long TMPDIR was used: $t" ;; esac

# A TMPDIR outside the denied roots is used as it is.
t=$(tmpdir "$(run TMPDIR="$ok" XDG_RUNTIME_DIR=/tmp)")
case "$t" in "$ok"/mo-eval.*) ;; *) fail "a good TMPDIR was not used: $t" ;; esac

# --keep-temp keeps the run folder.
t=$(tmpdir "$(env PATH="$fake:$PATH" TMPDIR="$ok" "$root/scripts/eval" --keep-temp 2>/dev/null)")
[ -e "$t/written" ] || fail "--keep-temp did not keep the run folder"
rm -rf "$t"
echo "ok: scripts/eval"
