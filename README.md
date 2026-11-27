<p align="center"><img src="assets/logo.svg" width="160" alt="A gear in four colours: black, white, gold and red"></p>

# magnum-opus

> The Great Work: burn away everything that isn't gold. Keep the gold.

One flow for building software with a coding agent, from the first idea to the merged commit. You read about fifteen lines. The agent does the rest, and the tests say whether it worked.

**Only the first step runs so far.** `distill` turns a note into a plan. The rest of the flow is still being built. The flow it replaces is [vicky-skills](https://github.com/vickydotbat/vicky-skills), which is version 1 and still the one to install today.

## The problem

Agents write. A lot.

Specs, plans, status reports, handoffs, logs. Most of it stops mattering the moment the code lands, and then it sits there and drifts. The next agent to read it can't tell which parts are still true. Neither can you.

I tried the fix everyone tries: more documents, a tracker, a pull request body the agent kept like a diary. Want to guess how much of it I read?

## The idea

Text comes in three kinds, and each kind gets one home.

| Kind | What it is | Where it lives | When it dies |
| --- | --- | --- | --- |
| **Truth** | Examples: given this, when that, then the other | Tests | Never |
| **Fluff** | The plan, so a person can follow along | The branch's first commit | At merge |
| **Decisions** | Why we chose it, so nobody un-chooses it by accident | Decision records | Never |

Fluff holds no rules. When prose and an example disagree, the example wins.

## How a piece of work goes

1. You read one screen. It lists what you'll be able to watch working, slice by slice, then the choices that are hard to undo, each with the agent's pick, then what's out of scope. That is the whole spec.
2. The plan becomes the first commit on the branch. It changes no files, so there is nothing to archive later.
3. Each slice is one commit. The agent writes that slice's examples, makes them pass, commits and pushes. A crash loses nothing, and a fresh session reads `git log` to find its place.
4. The forge squashes the branch at merge. The plan, the slices and every change of mind go with it. One short commit message stays, with the tests and any decision made on the way.

You don't need a tracker for any of this. Git already had the drawer.

## The four steps you'll type

| Command | Step | What it does |
| --- | --- | --- |
| `distill` | Plan | Turns your idea into the one screen, and makes it the branch's first commit. |
| `transmute` | Build | Builds one slice at a time: its examples, its tests, one commit. |
| `assay` | Review | Sends reviewers to break the branch before anyone else does. |
| `seal` | Finish | Writes a short pull request body and opens the pull request. It squashes the branch first only when the forge can't squash on merge. |

Only `distill` exists so far. The other three come next.

## Hermetic, the second plugin

A second plugin, `hermetic`, is planned for this marketplace. It runs each piece of work in a sealed box that holds only what the project declares, and lets nothing private out. It needs Nix, so it stays optional, and the flow above works without it. It will also be how this repo proves a change works everywhere, since a check in the box sees only what the project declares.

## What you won't find

- A spec folder.
- A status report.
- A hook that polices how the agent works. Hooks here guard your machine: what leaves it, what gets cleaned up, and work a crash would take.

## Thanks

The Great Work was never one alchemist's invention, and neither is this.

- [Addy Osmani's agent-skills](https://github.com/addyosmani/agent-skills), for a flow with a clear shape.
- [Matt Pocock's skills](https://github.com/mattpocock/skills), for slices that cut through every layer.
- Lauren Tan's pstack, for runs that keep going without you.
- [Cucumber](https://cucumber.io/docs/bdd/who-does-what/) and Matt Wynne's example mapping: "When the outcome (Then) is unclear, you don't have an example, you have a question."
- [OpenSpec](https://github.com/Fission-AI/OpenSpec), for the rule that a spec holds only what changes behaviour.
- [Shape Up](https://basecamp.com/shapeup/1.5-chapter-06), for writing down what you won't do.
- Michael Nygard, for decision records.

## Read next

- [GOALS.md](GOALS.md): what this project is for, and how a change gets weighed.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to propose and test a change.
- [docs/adr/](docs/adr/): the decisions, one per file.
