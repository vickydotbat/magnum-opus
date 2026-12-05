---
name: seal
description: Verify a finished branch from a clean clone, squash only when the forge cannot, open the pull request from its template, and wait on CI without merging. Typed by a person as seal.
disable-model-invocation: true
---

# Seal

> _Sigillum operis: verify the branch from a clean clone, tell only what state proves, and hand off without merging._

A **sealed branch** has passed its checks from a fresh clone of `HEAD`, holds a one-screen summary backed by state, and is handed off via pull request with CI waited on and no merge.

## Steps

1. **Clean-clone check**: find the repo's check command (from `AGENTS.md`, `scripts/check`, or its test runner) and run it from a fresh empty clone of `HEAD` using `<plugin>/lib/run-ts <plugin>/lib/seal.ts clean-clone --cmd "<check-cmd>"` (`<plugin>` as in `distill`). Untracked fixtures or dirty working-tree state never count. Done when the clean-clone check exits 0.
2. **Squash if non-squash forge**: check the repo's agent docs and forge capabilities. On a forge that squash-merges, never squash by hand. On a non-squash forge, only after step 1 passes, squash `<base>..HEAD` into one commit with the pull request title and body (and no agent `Signed-off-by:` unless repo docs ask for it) via `<plugin>/lib/run-ts <plugin>/lib/seal.ts squash ...`, and push with `--force-with-lease`. Done when the remote branch holds the state the forge expects.
3. **Open PR and wait on CI**: fill `.github/pull_request_template.md` when present (otherwise `What changes`, `Why`, and `Proof`, within one screen), open the pull request with `<plugin>/lib/run-ts <plugin>/lib/seal.ts pr ...` (or the repo's forge CLI), and wait on CI checks without merging. Never add agent `Signed-off-by:` and never merge. Done when the pull request URL and CI check status are handed over.
