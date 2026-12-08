# Sourced by scripts/test and scripts/eval. Under a coding agent that runs
# hermetic, TMPDIR is that session's own scratch folder, and a fixture or
# eval workspace made inside it is judged as that session's scratch, so a
# nested agent's writes there are refused. Start from the temp root instead,
# as hermetic's base() reads it.
if [ -n "${TMPDIR:-}" ] && [ -e "$TMPDIR/.hermetic-scratch" ]; then
  TMPDIR=$(dirname "$TMPDIR")
  export TMPDIR
fi
