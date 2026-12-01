// Claude Code adapter for lib/push-behind.ts: a PreToolUse hook on Bash that
// refuses a push of a branch that lacks the tip of origin's default branch,
// and tells the agent when it could not check one.
import process from "node:process";
import { decide, type Verdict } from "../lib/push-behind.ts";

type Event = {
  tool_name?: string;
  tool_input?: { command?: unknown };
  cwd?: string;
};

const chunks: Uint8Array[] = [];
for await (const c of process.stdin) chunks.push(c as Uint8Array);
let v: Verdict = { kind: "pass" };
try {
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Event;
  const command = event.tool_input?.command;
  if (event.tool_name === "Bash" && typeof command === "string") {
    v = decide(command, event.cwd ?? process.cwd());
  }
} catch {
  // fail open: a broken guard never blocks the agent
}
if (v.kind === "refuse") {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: v.message,
    },
  }));
} else if (v.kind === "notice") {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: v.message,
    },
  }));
}
