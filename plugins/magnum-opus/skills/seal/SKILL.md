---
name: seal
description: Verify a finished branch from a clean clone, squash only when the forge cannot, open the pull request from its template, and wait on CI without merging. Typed by a person as seal.
disable-model-invocation: true
---

# Seal

> _Sigillum operis: verify the branch from a clean clone, tell only what state proves, and hand off without merging._

A **sealed branch** has passed its checks from a fresh clone of `HEAD`, holds a one-screen summary backed by state, and is handed off via pull request with CI waited on and no merge.

## Steps

1. **Clean-clone check**: find the repo's check command (from `AGENTS.md`, `scripts/check`, or its test runner) and run it from a fresh empty clone of `HEAD` using `<plugin>/lib/run-ts <plugin>/lib/seal.ts clean-clone [--repo <dir>] --cmd "<check-cmd>"` (`<plugin>` as in `distill`). Pass `--repo <dir>` when working in a worktree. Untracked fixtures or dirty working-tree state never count. Done when the clean-clone check exits 0.
2. **Truth sweep and pre-land guard**: inspect `<base>..HEAD` and any docs affected by the diff (such as `README.md`, `AGENTS.md`, or skill docs) for stale file paths, counts, or claims; fix doc drift in a `Fix: <what broke>` commit and re-run step 1 if any file changed. Verify every repo-relative file path and check result in the pull request body exists and ran on `HEAD`, then run `<plugin>/lib/run-ts <plugin>/lib/seal.ts pre-land [--repo <dir>] --base <base> ...` (with `--body`, `--body-file`, or `--what`/`--why`/`--proof`) to block any unpaired `Red <n> of <total>:` commit, absolute local path, or missing path before pushing. Done when doc drift is fixed and `pre-land` exits 0.
3. **Unresolved pivots**: before any squash or PR, run `<plugin>/lib/run-ts <plugin>/lib/seal.ts pivots [--repo <dir>] --base <base> ...` (with `--body`, `--body-file`, or `--what`/`--why`/`--proof`) to surface any unresolved `Pivot:` follow-ups or blockers. When any remain, surface each one to the person and offer a `distill` handoff or a `Follow-up:` entry in the pull request body. Pivot items stay flagged unless explicitly closed or handed off. Done when `pivots` exits 0.
4. **Squash if non-squash forge**: check the repo's agent docs and forge capabilities. On a forge that squash-merges, never squash by hand. On a non-squash forge, only after steps 1–3 pass, squash `<base>..HEAD` into one commit with the pull request title and body (and no agent `Signed-off-by:` unless repo docs ask for it) via `<plugin>/lib/run-ts <plugin>/lib/seal.ts squash [--repo <dir>] ...`, and push with `--force-with-lease`. Done when the remote branch holds the state the forge expects.
5. **Open PR and wait on CI**: push the branch if any local commits remain (running any repo pre-push gate first, such as `scripts/eval --front-to-back`), fill `.github/pull_request_template.md` when present (otherwise `What changes`, `Why`, and `Proof`, within one screen; `format-body` renders it), open the pull request with `<plugin>/lib/run-ts <plugin>/lib/seal.ts pr [--repo <dir>] ...` (or the repo's forge CLI), and wait on CI checks without merging. Never add agent `Signed-off-by:` and never merge. Done when the pull request URL and CI check status are handed over.
6. **Patch-series fallback**: when the repo has no forge remote, write a bisectable `git format-patch` series with a cover letter and any repo-declared ticket trailers (and no agent `Signed-off-by:`), omitting empty `Plan:`/`Pivot:` commits and folding `Red` commits into their `Slice`, via `<plugin>/lib/run-ts <plugin>/lib/seal.ts format-patch [--repo <dir>] --base <base> --out <dir> ...`. Done when the cover letter and patches are written cleanly.
