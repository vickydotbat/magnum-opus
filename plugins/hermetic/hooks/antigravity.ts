// Antigravity adapter for hermetic: one script for each hook event, named by
// its first argument, so it answers in the event's own form even when the
// event cannot be read.
//   SessionStart: sweeps the landed worktrees, and answers {}.
//   SessionStart also makes the conversation's scratch folder.
//   PreToolUse: judges a file write with the scratch check, and run_command
//     with the scratch, main-checkout and push checks.
//     It answers {"decision":"deny"} with the reason, or {"decision":"ask"},
//     which leaves the call to Antigravity's own permission flow, with an
//     overwrite when the main-checkout check rewrote a branch change.
import { resolve } from "node:path";
import process from "node:process";
import { decide as mainCheckout } from "../lib/main-checkout.ts";
import { decide as pushBehind } from "../lib/push-behind.ts";
import { judgeCommand, judgePath, start } from "../lib/scratch.ts";
import { sweep } from "../lib/sweep.ts";

type Event = {
  conversationId?: unknown;
  cwd?: unknown;
  toolCall?: { name?: unknown; args?: Record<string, unknown> };
};

// Antigravity's tools that write a file, each naming it in TargetFile.
const FILE_TOOLS = [
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
];

const name = process.argv[2] ?? "";
const PASS = name === "PreToolUse" ? { decision: "ask" } : {};

function answer(event: Event): unknown {
  const cwd = typeof event.cwd === "string" ? event.cwd : process.cwd();
  const ctx = {
    session: typeof event.conversationId === "string"
      ? event.conversationId
      : "",
    tmp: process.env.TMPDIR,
  };
  if (name === "SessionStart") {
    start(ctx.session, ctx.tmp);
    // The hook has 30 s; the sweep stops by 25 s.
    sweep(cwd, { fetch: true, deadline: Date.now() + 25000 });
    return PASS;
  }
  if (name !== "PreToolUse") return PASS;
  const tool = String(event.toolCall?.name ?? "");
  const args = event.toolCall?.args ?? {};
  if (FILE_TOOLS.includes(tool) && typeof args.TargetFile === "string") {
    const v = judgePath(args.TargetFile, cwd, ctx);
    if (v.kind === "refuse") return { decision: "deny", reason: v.message };
  }
  if (tool === "run_command" && typeof args.CommandLine === "string") {
    const dir = typeof args.Cwd === "string" && args.Cwd
      ? resolve(cwd, args.Cwd)
      : cwd;
    const scratch = judgeCommand(args.CommandLine, dir, ctx);
    if (scratch.kind === "refuse") {
      return { decision: "deny", reason: scratch.message };
    }
    const push = pushBehind(args.CommandLine, dir);
    if (push.kind === "refuse") {
      return { decision: "deny", reason: push.message };
    }
    const d = mainCheckout(args.CommandLine, dir, {
      worktreeTool: "a worktree your coding agent can write",
    });
    if (d.kind === "refuse") return { decision: "deny", reason: d.message };
    if (d.kind === "rewrite") {
      return {
        decision: "ask",
        reason: push.kind === "notice"
          ? `${d.message}\n${push.message}`
          : d.message,
        overwrite: { CommandLine: d.command },
      };
    }
    if (push.kind === "notice") {
      return { decision: "ask", reason: push.message };
    }
  }
  return PASS;
}

let out: unknown = PASS;
try {
  const chunks: Uint8Array[] = [];
  for await (const c of process.stdin) chunks.push(c as Uint8Array);
  out = answer(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Event);
} catch {
  out = PASS; // fail open: a broken guard never blocks the agent
}
process.stdout.write(JSON.stringify(out));
