// Claude Code adapter for lib/sweep.ts: a SessionStart hook that removes
// the worktrees whose work has landed, in the repo the session starts in.
// It prints nothing, so it puts no words in the agent's context.
import process from "node:process";
import { sweep } from "../lib/sweep.ts";

const chunks: Uint8Array[] = [];
for await (const c of process.stdin) chunks.push(c as Uint8Array);
try {
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    cwd?: string;
  };
  // The hook has 30 s; the sweep stops by 25 s.
  sweep(event.cwd ?? process.cwd(), {
    fetch: true,
    deadline: Date.now() + 25000,
  });
} catch {
  // fail open: a broken sweep never blocks the session
}
