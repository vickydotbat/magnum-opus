// Claude Code adapter for lib/scratch.ts. At session start it makes the
// session's scratch folder and points the shell's TMPDIR at it through the
// session's environment file. Before a Write, Edit, MultiEdit, NotebookEdit
// or Bash call, it refuses a write straight into a shared temp folder or into
// another session's folder. A subagent shares its session's id, and so its
// folder.
import process from "node:process";
import {
  judgeCommand,
  judgePath,
  start,
  type Verdict,
} from "../lib/scratch.ts";

type Event = {
  hook_event_name?: string;
  session_id?: unknown;
  cwd?: unknown;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
};

const chunks: Uint8Array[] = [];
for await (const c of process.stdin) chunks.push(c as Uint8Array);
let v: Verdict = { kind: "pass" };
try {
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Event;
  const session = typeof event.session_id === "string" ? event.session_id : "";
  const cwd = typeof event.cwd === "string" ? event.cwd : process.cwd();
  const ctx = { session, tmp: process.env.TMPDIR };
  const input = event.tool_input ?? {};
  if (event.hook_event_name === "SessionStart") {
    start(session, ctx.tmp, process.env.CLAUDE_ENV_FILE);
  } else if (event.tool_name === "Bash" && typeof input.command === "string") {
    v = judgeCommand(input.command, cwd, ctx);
  } else {
    const path = input.file_path ?? input.notebook_path;
    if (typeof path === "string") v = judgePath(path, cwd, ctx);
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
}
