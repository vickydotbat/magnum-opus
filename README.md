# magnum-opus

<p align="center"><img src="plugins/magnum-opus/assets/logo.svg" width="160" alt="A gear in four colours: black, white, gold and red"></p>

> The Great Work. Turn lead to gold, and burn away the rest.

One flow for building software with a coding agent, from the first idea to a green pull request. You read about fifteen lines. The agent does the rest.

**Plan, build, review, and finish run end-to-end.** `distill` turns a note into a plan, `transmute`, the build step, builds every slice of it in one run, one commit per slice, `assay`, the review step, checks gates and isolates proof-based reviewers, and `seal`, the finish step, verifies and hands off the branch. To try it, type this in Claude Code:

```text
/plugin marketplace add vickydotbat/magnum-opus
/plugin install magnum-opus@magnum-opus
```

Or in Antigravity:

```text
agy plugin install https://github.com/vickydotbat/magnum-opus/tree/main/plugins/magnum-opus
```

The flow it replaces is [vicky-skills](https://github.com/vickydotbat/vicky-skills), version 1.

## The problem

The bottleneck is no longer the code, it's your attention. Agents write quite a lot: specs, plans, status reports, handoffs, logs. How much of it sits and rots once the code lands?

I tried what everyone else is hawking: more documents, more specs, a tracker, pull request bodies the agent keeps like a diary, and so many more strategies that produced endless piles of unreadable fluff.

Who's going to read all that? _Certainly not me._

## The idea

But when we're reading less and less, how does plain language get proven in code? That's where Example-Driven Development comes in.

Text comes in three kinds, and each kind gets one home.

| Kind          | What it is                                           | Where it lives            | When it dies |
| ------------- | ---------------------------------------------------- | ------------------------- | ------------ |
| **Truth**     | Examples: given this, when that, then the other      | Tests                     | Never        |
| **Fluff**     | The plan, so a person can follow along               | The branch's first commit | At merge     |
| **Decisions** | Why we chose it, so nobody un-chooses it by accident | Decision records          | Never        |

Fluff holds no rules. When prose and an example disagree, the example wins.

## How a piece of work goes

1. You read one screen that lists the slices, the choices that are hard to undo (each with the agent's pick) and what's out of scope. That is the whole spec, and it's more than you'll ever need with a powerful model.
2. The plan becomes the first commit on the branch. It changes no files, so there is nothing to archive later.
3. Each slice is one commit. The agent writes that slice's examples, makes them pass, commits and pushes. A crash loses nothing, and a fresh session reads `git log` to find its place.
4. The forge squashes the branch at merge. The plan, the slices and every change of mind go with it. One short commit message stays, with the tests and any decision made on the way.

You don't need a tracker for any of this. Git already had the drawer.

## The four steps you'll type

| Command     | Step   | What it does                                                                                                                         |
| ----------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `distill`   | Plan   | Turns your idea into the one screen, and makes it the branch's first commit.                                                         |
| `transmute` | Build  | Builds every slice in one run: its examples, its tests, one commit each.                                                             |
| `assay`     | Review | Sends reviewers to break the branch before anyone else does.                                                                         |
| `seal`      | Finish | Writes a short pull request body and opens the pull request. It squashes the branch first only when the forge can't squash on merge. |

All four steps — `distill`, `transmute`, `assay`, and `seal` — are available.

Two steps start on their own. `cohobate`, the rebase step, brings any branch up to date with a base that moved: it keeps what landed and rewrites the branch's conflicts in the landed form. `sublimate`, the move-left step, turns a fault CI, a review or a person caught into a check at the earliest stage that could have caught it.

## What you won't find

- A spec folder.
- A status report.
- A hook that polices how the agent works. Hooks here guard your machine: what leaves it, what gets cleaned up, which checkout an agent changes, and work a crash would take.

## Thanks

The Great Work was never one alchemist's invention, and neither is this.

- [Addy Osmani's agent-skills](https://github.com/addyosmani/agent-skills), for a flow with a clear shape.
- [Matt Pocock's skills](https://github.com/mattpocock/skills), for slices that cut through every layer.
- [Lauren Tan's pstack](https://github.com/cursor/plugins/tree/main/pstack), for runs that keep going without you.
- [Cucumber](https://cucumber.io/docs/bdd/who-does-what/) and Matt Wynne's example mapping: "When the outcome (Then) is unclear, you don't have an example, you have a question."
- [OpenSpec](https://github.com/Fission-AI/OpenSpec), for the rule that a spec holds only what changes behaviour.
- [Shape Up](https://basecamp.com/shapeup/1.5-chapter-06), for writing down what you won't do.
- Michael Nygard, for decision records, and the [architecture decision record collection](https://github.com/architecture-decision-record/architecture-decision-record) for their form.

---

# hermetic

<p align="center"><img src="assets/hermetic.svg" width="160" alt="A white flask, half full of gold, sealed with a red stopper and a gold band"></p>

> The sealed vessel. Each work in its own flask, and nothing leaks out.

A companion to the magnum-opus flow. The flow keeps each piece of work on its own branch; hermetic gives each branch its own room: every agent works in a checkout of its own, so agents working in parallel never collide, and your checkout stays where you left it. It is optional: installing it is the opt-in, and the flow above works without it.

```text
/plugin marketplace add vickydotbat/magnum-opus
/plugin install hermetic@magnum-opus
```

Or in Antigravity:

```text
agy plugin install https://github.com/vickydotbat/magnum-opus/tree/main/plugins/hermetic
```

- **A branch is a worktree.** When an agent starts or switches a branch in the main checkout, hermetic makes a worktree under `.worktrees/<name>` instead, moves the agent into it, and tells it so. From then on, a command the agent runs in the main checkout is refused, and the refusal names `git -C <worktree>` to run it there. Whenever `.worktrees/` exists, however its worktrees were made, hermetic adds it to the repo's local exclude file, so the folder never shows in `git status`. A new branch made from the default branch, named or checked out, starts at origin's default branch, fetched just then; offline, it starts at origin's default branch as last fetched. Any other start point stays as named. The main checkout stays on the branch you left it on; only you switch it.
- **A push waits for what landed.** When an agent pushes a branch that lacks the tip of origin's default branch, hermetic fetches that branch, for 8 seconds at most, and refuses the push. The refusal lists the commits that landed since the branch forked and the files both sides changed, then tells the agent how to rebase onto them: what landed owns the form, the branch owns its behaviour, with a backup branch and a push with `--force-with-lease`. A push to the default branch, to another remote, a delete or a dry run is not checked. Offline, the push runs and the agent is told it was not checked.
- **Each session writes scratch in its own folder.** When a session starts, hermetic makes `<TMPDIR, or /tmp>/<session id>` and, under Claude Code, points the shell's `TMPDIR` at it wherever the shell can write it, so `mktemp` lands there. Under Claude Code's sandbox, which mounts it read-only, the shell keeps its own `TMPDIR`. A file the agent's write tool writes, or a shell redirect or `tee` writes, straight into `/tmp`, `/var/tmp` or `/dev/shm`, or into another session's folder, is refused and steered to the session's own, or, where the shell cannot write that, to a folder from `mktemp -d`. A subagent shares its session's folder. A path the shell expands is not checked, and the folder stays after the session ends.
- **Worktrees clean up after themselves.** When a session starts, hermetic removes each worktree under `.worktrees/` or `.claude/worktrees/` whose branch has landed in the default branch, a squash merge included. That covers the ones Claude Code's own worktree tool made, once the session that made one has ended. It keeps the branch, and keeps any worktree that holds uncommitted, untracked or ignored files, has no commit that changes a file, is locked, or was worked in within the last hour. It sweeps again, without fetching, each time it makes a new worktree.
- **One session, one worktree.** The first time a session writes in a free worktree, the worktree becomes that session's, for as long as the session lives and keeps working. From then on, hermetic refuses that session's writes and file-changing shell commands anywhere else in the repo: in the main checkout, in a sibling worktree, and in a worktree another live session holds. Reading anywhere stays open, and a throwaway repo under the temp folder is left alone unless the session works in it. A session may remove a clean leftover worktree that no live session holds with plain `git worktree remove`; one with uncommitted, untracked or ignored files, a locked one, or `--force` is yours to run, and the refusal gives the command. A refusal names the worktree's holder and gives the command that frees it. Freeing another live session's worktree is yours to run, never the agent's; a session may free its own once it has moved on, as after a branch change. A worktree frees itself when its session ends, its process is gone, or it has been idle for 10 minutes. Antigravity has no session end, so its sessions free theirs only those last two ways. It guards writes the agent's tools make and the shell commands it can read; it is a guard against mistakes, not a wall, so a script that writes files on its own still can.
- **You can turn it off for one repo.** Run `git config hermetic.guard off` in a repo, such as a notes vault, and every part of hermetic leaves that repo alone. Only the exact value `off`, set in the repo itself, counts. An agent's command that sets it, through `git config`, `git -c` or a write to a git config file, is refused.

hermetic runs under Claude Code and Antigravity.

With Claude Code's sandbox on, the agent's shell cannot make a worktree, so hermetic stops the command, changes nothing, and tells the agent to make one with Claude Code's own worktree tool and run the branch command again inside it. This part needs no Nix. Later, hermetic will run each piece of work in a sealed box that holds only what the project declares and lets nothing private out. That part will need Nix, and it will be how this repo proves a change works everywhere.

---

## Read next

- [AGENTS.md](AGENTS.md#goals): what this project is for, how a change gets weighed, and how to work in this repo.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to propose and test a change.
- [docs/adr/](docs/adr/): the decisions, one per file.
