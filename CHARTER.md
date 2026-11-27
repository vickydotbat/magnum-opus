# Charter

What magnum-opus is for, and the rules every skill and hook in it serves. A change to a rule here is a decision record in `docs/adr/`.

## Why it exists

- The kit before this one grew to 48 skills and 51 hook scripts by November 2026. Six of its hooks policed the order of the agent's work, and refused the agent's retry too.
- Its author read 744 examples in 30 days and reworded 2. Her edits were cuts and comments.
- Its pull request bodies grew long, because the skills told the agent to keep its state there.
- Its tracker was heavy, and she seldom opened it.

That kit is version 1 of this one. It stays in use until this one is complete, and then keeps the general skills a person starts.

## Three kinds of text

- **Truth: the examples.** They are the thing to prove, and they live on as tests.
- **Fluff: the plan.** It makes the work easy to understand, and it dies at merge.
- **Decisions.** They stop a regression, and they are kept as decision records.

Rules:

- Fluff holds no rules. A behaviour named only in prose becomes an example, or it is cut.
- When prose and an example disagree, the example is right.
- An unclear outcome is a question, never an example.
- A spec holds only what would change observable behaviour.

## The plan is one screen

- A purpose line.
- Slices, each named by what the user can watch work.
- Flags: the choices that are hard to undo, each with the agent's pick.
- A "Not doing" list.

The human approves the plan and never the examples. The agent writes each slice's examples when that slice's turn comes. The human can read them afterwards and strike one.

## Where things live

| Thing | Lives in | Dies when |
| --- | --- | --- |
| The plan | The branch's first commit, with no file changes | The squash |
| Progress | One commit per slice, pushed after each | The squash |
| A change of plan | A new commit that says what changed | The squash |
| What changed, and why | The pull request body, which is the squash message | Never |
| The examples | Tests | Never |
| Decisions | Decision records | Never, only superseded |

- A new session reads the branch log, the plan and the test run. Nobody writes a handoff.
- The branch is squashed once, when it goes ready.
- ADR-0001 holds the reason.

## The pull request

- No skill opens a pull request during the build. The finish step opens it.
- The body is a summary of what the pull request contains.
- The body is short enough to read in one go.
- The body is written as if the repo squash-merges, so it stands alone as the commit's message.
- The body never holds state.

## Hooks

- A hook guards the environment: what leaves the machine, git identity, cleanup, lost work, one sealed space per effort.
- A hook reads state, never the agent's words.
- No hook polices the order of the agent's work.

## Tracker

- The flow needs none. Git holds the plan, the progress and the record.
- A project that has a tracker may list its efforts there, one title and one link each.

## What this costs

- The human reads about fifteen lines per effort.
- A wrong example shows up after its code exists. A slice is one commit, so that is one commit to redo.
- A repo that keeps single commits skips the squash and drops only the empty plan commits.
- The slices, their order and the plan are gone after the merge.

## What proves it

- One real change built this way on a real forge.
- An eval where a fresh session picks up a branch from its log alone.

One trial ran on 2026-11-27, in a practice repo, with one run per case. A reviewer's request reversed a recorded decision. An agent with the full branch log named the plan and the slices, and declined the request. An agent with only the squashed branch knew the decision from its record, built a narrower change that kept the decision's guarantee, and wrote a second record unasked. That is an anecdote, and it proves nothing yet.

## Open

- Whether a forge opens a pull request on a branch whose first commit is empty.
- How the review step works, and its cap.
- How several efforts are listed when a project has no tracker.
- Whether the agent must follow a template for commit descriptions, and what it holds for the plan commit, a slice commit, a plan-change commit and the squash.
