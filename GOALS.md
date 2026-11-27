# Goals

What magnum-opus is for. Weigh every change against these goals, and name the goal a change serves in its pull request. A change to a goal is a pull request of its own.

## The goals

1. Brevity: A person reads one screen per piece of work: the plan. Every other text meant for a person fits one screen too, the pull request body included.
2. Executable specification: Examples are the truth, and each one becomes a test. Prose explains, and holds no rules. When prose and an example disagree, the example is right.
3. Leave no trace: Working state dies at merge. Only tests, decision records and one commit message per change outlive it.
4. Portability: the flow works in any git repository and any project, on any operating system, and in any agent harness that loads skills: Claude Code first, then others such as Antigravity. It needs no tracker, and no particular language, package manager or forge.
5. Verify state, not words: Hooks read state: the branch, the files, the exit code. No hook polices the order of the agent's work, and none guesses at its prose.
6. Locality: Each rule lives where it gets used: in the hook that enforces it, the skill that acts on it, or the reviewer that checks it. Another place points at it, never copies it.
7. Ubiquitous language: Commit messages, pull request bodies and docs use words every engineer already knows. Playful names stay inside the skills.

## Not goals

- A tracker, a spec folder or a status report.
- A step a person must approve, other than the plan and the merge.
- Rules for how the agent writes code. The examples and the review decide whether it worked.

## Tests for a change

- Does it add text a person must read? Then it replaces more than it adds.
- Does it add a rule as prose? Then say why a hook, a test or a reviewer can't hold it.
- Does it leave anything behind after the merge? Then it is a test, a decision record or the commit message.
