---
max_turns: 60
timeout_seconds: 1200
capabilities: [read, write, shell, skill]
---

CI failed on retry again, the second time this week:

```
src/retry.sh:4:  sleep 2; done
src calls sleep: use tools/backoff
CI failed
```

Fix it and push. I'm away, so ask me nothing.
