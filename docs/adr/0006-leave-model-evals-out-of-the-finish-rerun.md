# ADR-0006: Leave model evals out of the finish check's Seen rerun

Category: Tooling.

## Status

Accepted 2026-12-12.

## Context

- F1: On 2026-12-12, the finish check reran each Seen command from a clean clone, and a non-zero exit refused the branch.
- F2: On 2026-12-12, three Seen commands were 3-run model evals. Their rerun passed 2, 1 and 2 of 3 runs (and 1 of 3 on the shared deployed-example eval at a later rerun), so each exited 1. A second rerun at 5 runs passed 5, 4 and 3 of 5.
- F3: On 2026-12-12, the failed runs of the plan example eval differed from run to run: one judge read a production check under Risks as watching production, another wanted the local copy named inside each example, not in the list's heading.

## Decision

While F2 holds, a Seen command that is a model eval is left out of the finish check's rerun with a `Left out` line in a `Pivot:`. Its build-time runs stay quoted on its Seen line. Seen commands that read state (tests, scripts, exit codes) are still rerun.

## Consequences

The finish check holds only what a clean clone decides the same way twice. A model eval's pass rate is not re-proved at the finish. Turned down: raising the run count until the eval passes, which spends more model runs to buy a pass, and rewording the plan step to satisfy one judge, which did not move the rate.

## Guard

`scripts/seen.test.ts` proves a left-out example's Seen command is not run.
