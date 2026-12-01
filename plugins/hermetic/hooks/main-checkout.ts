// Claude Code adapter for lib/main-checkout.ts: a PreToolUse hook on Bash
// that passes the command, folder and session to the decision, and turns its
// answer into Claude Code's hook output.
import process from "node:process";
import { agentPid } from "../lib/lease.ts";
import { decide } from "../lib/main-checkout.ts";

type Event = {
  tool_name?: string;
  tool_input?: Record<string, unknown> & { command?: unknown };
  cwd?: string;
  session_id?: unknown;
};

const chunks: Uint8Array[] = [];
for await (const c of process.stdin) chunks.push(c as Uint8Array);
let event: Event;
try {
  event = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Event;
} catch {
  process.exit(0);
}
const input = event.tool_input ?? {};
if (event.tool_name !== "Bash" || typeof input.command !== "string") {
  process.exit(0);
}
let d: ReturnType<typeof decide>;
try {
  // With the session, the command guard judges every file the command
  // changes; without one, only a branch change.
  const session = typeof event.session_id === "string" && event.session_id
    ? { who: { session: event.session_id, pid: agentPid() } }
    : {};
  d = decide(input.command, event.cwd ?? process.cwd(), {
    worktreeTool: "your EnterWorktree tool",
    deadline: Date.now() + 8000,
    ...session,
  });
} catch {
  process.exit(0); // fail open: a broken guard never blocks the agent
}
if (d.kind === "rewrite") {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput: { ...input, command: d.command },
      additionalContext: d.message,
    },
  }));
} else if (d.kind === "refuse") {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: d.message,
    },
  }));
}
