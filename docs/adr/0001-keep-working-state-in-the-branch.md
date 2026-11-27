# ADR-0001: Keep working state in the branch

Category: Process.

## Status

Accepted 2026-11-27.

## Context

- F1: By 2026-11-27, pull request bodies in the earlier kit had grown long, because its skills kept the agent's state there.
- F2: By 2026-11-27, plan and log files had gone stale after their code merged, and later agents read them as current.
- F3: On 2026-11-27, the project's forge squash-merged a branch into one commit and dropped the branch's own commits.

## Decision

While F1, F2 and F3 hold, an effort's plan and progress live only in its branch's commits: the plan first, then one commit per slice or change of plan. Only tests, decision records and the merged commit's message outlive the merge.

## Consequences

A new session reads the branch log, not a handoff. After the merge, nobody can see the plan or the order of the work. No migration: the earlier kit's efforts finish in its own flow. Turned down: a plan file in the repository, which drifts when its cleanup is skipped.

## Guard

Review only.
