# Goals

What magnum-opus is for. Weigh every change against these goals, and name the goal a change serves in its pull request. A change to a goal is a pull request of its own.

## The goals

1. Brevity: A person reads one screen per piece of work, the plan. Every other text meant for a person fits one screen too, the pull request body included.
2. Executable specification: Examples are the truth, and each one becomes a test. Prose explains, and holds no rules. When prose and an example disagree, the example is right.
3. Leave no trace: Working state dies at merge. Besides the code, a change leaves only its tests, its decision records and one commit message.
4. Portability: the flow works in any git repository and any project, in any environment, and in any coding agent that loads skills, Claude Code first, then others such as Antigravity. It assumes nothing about where it runs: any operating system, in or out of a sandbox, container or virtual machine, online or offline, with or without a desktop or a terminal. It needs no tracker, and no particular project language, package manager or forge. Its one prerequisite is a JavaScript runtime, Deno or Node, which runs its scripts and hooks.
5. Verify state, not words: Hooks and tests read the branch, the files and the exit code. None polices the order of the agent's work, and none guesses at its prose.
6. Locality: Each rule lives where it gets used, in the hook that enforces it, the skill that acts on it, or the reviewer that checks it. Another place points at it, never copies it.
7. Ubiquitous language: Commit messages, pull request bodies and docs use words every engineer already knows. Playful names stay inside the skills.
8. Independence: magnum-opus is not built around any repository, and no repository has to be built around it. It reads what a repo, tracker or doc says as a lead, and checks each claim against state before it acts on it. A repo may declare its preferences in its agent docs, such as how it lands changes or whether it wants AI use disclosed. With none declared, the flow runs on its defaults.
9. Out of the way: with the plugin installed, an agent can do any task without starting a skill or meeting a hook. A skill the agent starts on its own, and every word the plugin puts in the agent's context, stays only while an eval shows the agent does worse without it.

## Benchmark

Measure the finished work against the strictest maintainer you can name, such as one on the Linux kernel. By that project's own rules, the history, the commit messages and the pull request text are right, and each fact in them is true.

## Not goals

- A tracker, a spec folder or a status report.
- A step a person must approve, other than the plan and the merge.
- Rules for how the agent writes code. The examples, their red and green runs, and the review decide whether it worked.

## Tests for a change

- Does it add text a person or an agent must read? Then it replaces more than it adds.
- Does it add a rule as prose? Then say why a hook, a test or a reviewer can't hold it.
- Does it leave anything behind after the merge? Then it is a test, a decision record or the commit message.
- Does it assume something about the repo it runs in? Then prove it in a sealed box against a repo that declares nothing. The planned `hermetic` plugin will run that box.
