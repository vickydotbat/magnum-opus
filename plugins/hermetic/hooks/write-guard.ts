// Claude Code adapter for lib/write-guard.ts: a PreToolUse hook on file tools
// that refuses writes into the main checkout.
import { resolve } from "node:path";
import process from "node:process";
import { guard } from "../lib/write-guard.ts";

// The file tools, by the input field that names the file they write.
const WRITES: Record<string, string> = {
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};

const chunks: Uint8Array[] = [];
for await (const c of process.stdin) chunks.push(c as Uint8Array);
try {
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    session_id?: unknown;
    cwd?: unknown;
    tool_name?: unknown;
    tool_input?: Record<string, unknown>;
  };
  if (typeof event.session_id !== "string" || !event.session_id) {
    process.exit(0);
  }
  const who = { session: event.session_id };
  const opts = { deadline: Date.now() + 8000 };
  const field = WRITES[String(event.tool_name)];
  const path = field ? event.tool_input?.[field] : undefined;
  if (typeof path !== "string" || !path) {
    process.exit(0);
  }
  const cwd = typeof event.cwd === "string" ? event.cwd : process.cwd();
  const v = guard(resolve(cwd, path), who, { ...opts, cwd });
  if (v.kind === "deny") {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: v.message,
      },
    }));
  }
} catch {
  // fail open: a broken guard never blocks the agent
}
