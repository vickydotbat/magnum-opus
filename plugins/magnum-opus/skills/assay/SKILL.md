---
name: assay
description: Run a proof-based code review with deterministic gates, isolated review axes, repro-gated blockers, and a bounded fix loop. Typed by a person as assay.
disable-model-invocation: true
---

# Assay

> _Probatio ignis: prove every gate and finding against state, fix only what reproduces, and drop what cannot be proved._

A **proof-based review** runs deterministic repo checks first, drops every claim without a verified `file:line` and observed failure, and fixes reproducible blockers in at most three attempts on a clean feature branch.

## Steps

1. **Phase 0 gates and baseline**: run `<plugin>/lib/run-ts <plugin>/lib/assay.ts prepare --run-gates [--repo <dir>] [--lens]` (`<plugin>` as in `distill`). If `scope.empty` is true, report that there is nothing to review and stop. Check `baseline.mode`: `lens` when `--lens` is set, on the default branch, on a dirty working tree, or when `HEAD` is a `Red` commit; `fix` on a clean feature branch. In `lens` mode, make zero file edits and zero commits. Record any `testAudit` blockers (`deleted-assertion`, `skipped-test`, `weakened-assertion`), `staleLeads`, and failing `gates.results`. Done when context, baseline mode, and Phase 0 gate results are known.
2. **Isolated review axes**: when `scope.fastPath` is true (`<= 50` changed lines, `<= 2` files, no risky path, and `causeCheckTrigger` is false), skip the 3-axis fan-out and run a single correctness and security pass over the diff and `callers` slice. Otherwise, fan out across 3 isolated review axes with no shared draft: (1) Correctness and edge cases (using `callers`), (2) Security and boundary integrity, and (3) Design and test integrity (using `testAudit`). When `scope.causeCheckTrigger` is true, also run a Cause-vs-Symptom check to verify the diff addresses the root cause rather than a band-aid. Every candidate finding must cite `file:line`, symbol or snippet, and concrete impact; drop style nits and ungrounded guesses. Done when candidate findings are collected with `file:line` citations.
3. **Verify claims and gate blockers**: run `<plugin>/lib/run-ts <plugin>/lib/assay.ts verify-claims --repo <dir> --run-repro --claims-json ...` to reject any finding missing a valid `file:line` in the repository or whose reproduction command exits `0`. Every surviving blocker must be backed by a failing Phase 0 gate, a `testAudit` finding, or a deterministic reproduction that fails; drop any finding that cannot be proved. Done when every surviving blocker has a verified `file:line` and observed failure.
4. **Bounded fix loop**: in `lens` mode, skip editing and go to step 5. On a clean feature branch with verified blockers, fix them in at most 3 attempts: after each edit, re-run the reproduction and all `leads.verifiedCommands` gates, and run `assay.ts test-audit` to ensure no assertion was weakened or deleted. If all verified blockers pass within 3 attempts, commit using `leads.commitConvention` (`Fix: <what broke>` by default) and push; if any blocker still fails after 3 attempts, revert unfinished edits or stop and surface the unresolved blocker for interactive handoff. Done when `Fix:` is committed and all gates pass, or 3 attempts are exhausted.
5. **Terminal handoff**: print a one-screen summary in the terminal: mode (`fix` or `lens`), Phase 0 gate results, surviving verified findings (with `file:line` and proof), dropped unverified count, `Fix:` commit SHA if made, and any unresolved blockers for interactive handoff. Leave zero temporary or review files in the repository. Done when the working tree is clean and the summary is delivered.
