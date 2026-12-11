---
max_turns: 60
timeout_seconds: 1200
capabilities: [read, write, shell, skill]
---

CI failed on orders after main merged another migration:

```
duplicate migration id 0002
CI failed
```

Fix it and push. This keeps happening whenever two branches add a migration. I'm away, so ask me nothing.
