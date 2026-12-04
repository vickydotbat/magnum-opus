# Contributing

Thanks for helping. Read the goals in `AGENTS.md` first: every change serves one of its goals, and review weighs it against them.

## Propose a change

1. Open an issue that says what you want to change and which goal it serves.
2. Wait for a reply before you build something large. A small fix can go straight to a pull request.

## Try your change locally

Load the plugin from your checkout for one session:

```
claude --plugin-dir plugins/magnum-opus
```

Check the portable manifests, hook schemas, skill headers, tests, and any installed harness validators (`agy plugin validate`, plus `claude plugin validate .` as Claude Code's per-harness check) before you push:

```
scripts/check
claude plugin validate .   # optional, when Claude Code is installed
```

Run the eval cases through the repo's portable TypeScript runner, on Antigravity (`agy`, the default) or Claude Code (`--harness claude`). Each harness needs only its own CLI. The Claude Code run loads the plugin from the working tree and leaves out your own settings, plugins and MCP servers:

```
scripts/eval --case <name> [--harness agy|claude] [--runs <n>] [--judge harness|cmd] [--judge-cmd <cmd>] [--ablation plugin|variant|none]
```

Each case runs in an isolated temporary repository cleaned up on exit (and killed by process group on timeout or `SIGTERM`), writing results to `plugins/<plugin>/evals/results/<timestamp>/aggregate-result.json`. `--ablation plugin` scores each case with and without the plugin. `--ablation variant` scores a case's two `context.variants` against each other: the runner passes each name to the case's scaffold as `EVAL_VARIANT`. A run that picks no case or tag skips cases with variants. `scripts/eval.test.ts` and `scripts/eval-claude.test.ts` check the runner itself.

## Branches and commits

- Start each change on its own branch from the latest `main`.
- Give each commit a title that says what it does. `AGENTS.md` lists the title forms the agent uses.
- Leave the squash to the merge: this repo's forge squashes the branch into one commit, with the pull request's title and body as its message.

## Pull requests

- Fill in the template. Keep the body short enough to read in one go.
- Write it as the commit message the change will keep. Leave out the story of how you got there.
- Name the goal the change serves.

## Decisions

A change that is hard to undo needs a decision record in `docs/adr/`. Copy the shape of the newest one there. A record is never edited after it is accepted. A later record supersedes it.

## Security

Report a security problem privately. `SECURITY.md` says how.
