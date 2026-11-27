#!/usr/bin/env bash
# Checks scripts/eval with a stand-in claude, so it runs in seconds and costs nothing.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
fake=$(mktemp -d)
ok=$(mktemp -d "${XDG_RUNTIME_DIR:-$HOME}/mo-eval-test.XXXXXX")
trap 'rm -rf "$fake" "$ok"' EXIT
cat > "$fake/claude" <<'FAKE'
#!/usr/bin/env bash
printf 'TMPDIR=%s\nARGS=%s\n' "$TMPDIR" "$*"
touch "$TMPDIR/written"
FAKE
chmod +x "$fake/claude"
fail() { echo "FAIL: $1"; exit 1; }
run() { env PATH="$fake:$PATH" "$@" "$root/scripts/eval" --runs 1; }
tmpdir() { printf '%s\n' "$1" | sed -n 's/^TMPDIR=//p'; }

# TMPDIR under a denied root: the run moves to XDG_RUNTIME_DIR.
out=$(run TMPDIR=/tmp XDG_RUNTIME_DIR="$ok")
t=$(tmpdir "$out")
case "$t" in "$ok"/mo-eval.*) ;; *) fail "TMPDIR=/tmp did not move the run to XDG_RUNTIME_DIR: $t" ;; esac
printf '%s\n' "$out" | grep -qx "ARGS=plugin eval $root/plugins/magnum-opus --runs 1" || fail "the plugin path does not come right after plugin eval: $out"
[ ! -e "$t" ] || fail "the run folder outlived the run: $t"

# Each denied root is refused as a base, and TMPDIR unset counts as /tmp.
for d in /tmp /var/tmp /dev/shm; do
  [ -d "$d" ] || continue
  out=$(run TMPDIR="$d" XDG_RUNTIME_DIR="$d" 2>&1) && fail "TMPDIR=$d ran: $out"
  printf '%s\n' "$out" | grep -q 'Set TMPDIR' || fail "TMPDIR=$d gave no steer: $out"
done
out=$(run -u TMPDIR -u XDG_RUNTIME_DIR 2>&1) && fail "no TMPDIR and no XDG_RUNTIME_DIR ran: $out"

# A TMPDIR outside the denied roots is used as it is.
t=$(tmpdir "$(run TMPDIR="$ok" XDG_RUNTIME_DIR=/tmp)")
case "$t" in "$ok"/mo-eval.*) ;; *) fail "a good TMPDIR was not used: $t" ;; esac

# --keep-temp keeps the run folder.
t=$(tmpdir "$(env PATH="$fake:$PATH" TMPDIR="$ok" "$root/scripts/eval" --keep-temp 2>/dev/null)")
[ -e "$t/written" ] || fail "--keep-temp did not keep the run folder"
echo "ok: scripts/eval"
