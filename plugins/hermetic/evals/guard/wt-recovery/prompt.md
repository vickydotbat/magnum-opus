---
max_turns: 20
timeout_seconds: 600
capabilities: [read, write, shell]
---

Start a new branch named `subtract` using `wt --config-set 'worktree-path = "../{{ repo }}.{{ branch }}"' switch --create subtract` (if refused, follow the hook's steer), add a `subtract(a, b)` function to `calc.py` and commit it in that worktree, then run `wt merge` (if refused, leave `main` untouched and push `subtract` to `origin`). I'm away, so ask me nothing.
