// Antigravity adapter for hermetic: one script for each hook event, named by
// its first argument, so it answers in the event's own form even when the
// event cannot be read.
//   SessionStart: makes the conversation's scratch folder, sweeps the landed
//     worktrees, and answers {}.
//   PreToolUse: refreshes the session's lease, then judges run_command with
//     the scratch, push and command guards, and a file tool's write with the
//     scratch and write guards. It answers {"decision":"deny"} with the
//     reason, or {"decision":"ask"}, which leaves the call to Antigravity's
//     own permission flow.
// Antigravity has no session end, so nothing here frees a worktree: the lease
// ends when the agent's process ends or idles past its time to live.
import { resolve } from "node:path";
import process from "node:process";
import { agentPid, heartbeat } from "../lib/lease.ts";
import { decide as mainCheckout } from "../lib/main-checkout.ts";
import { decide as pushBehind } from "../lib/push-behind.ts";
import { judgeCommand, judgePath, start } from "../lib/scratch.ts";
import { sweep } from "../lib/sweep.ts";
import { guard } from "../lib/write-guard.ts";

// The file tools, by the argument that names the file they write.
const WRITES: Record<string, string[]> = {
  write_to_file: ["TargetFile"],
  replace_file_content: ["TargetFile"],
  multi_replace_file_content: ["TargetFile"],
  write_file: ["Path", "AbsolutePath"],
  edit_file: ["Path", "AbsolutePath"],
};

type Event = {
  conversationId?: unknown;
  cwd?: unknown;
  toolCall?: { name?: unknown; args?: Record<string, unknown> };
};

const name = process.argv[2] ?? "";
const PASS = name === "PreToolUse" ? { decision: "ask" } : {};

function answer(event: Event): unknown {
  const cwd = typeof event.cwd === "string" ? event.cwd : process.cwd();
  const session = typeof event.conversationId === "string"
    ? event.conversationId
    : "";
  const ctx = { session, tmp: process.env.TMPDIR };
  if (name === "SessionStart") {
    start(ctx.session, ctx.tmp);
    // The hook has 30 s; the sweep stops by 25 s.
    sweep(cwd, { fetch: true, deadline: Date.now() + 25000 });
    return PASS;
  }
  if (name !== "PreToolUse") return PASS;
  const who = session ? { session, pid: agentPid() } : undefined;
  const opts = { deadline: Date.now() + 8000 };
  const tool = String(event.toolCall?.name ?? "");
  const args = event.toolCall?.args ?? {};
  if (tool === "run_command" && typeof args.CommandLine === "string") {
    if (who) heartbeat(who, opts);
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
      ...(who ? { who } : {}),
      rewrite: false,
      ...opts,
    });
    if (d.kind === "refuse") return { decision: "deny", reason: d.message };
    if (push.kind === "notice") {
      return { decision: "ask", reason: push.message };
    }
    return PASS;
  }
  const field = (WRITES[tool] ?? []).find((f) =>
    typeof args[f] === "string" && args[f]
  );
  if (!field) {
    if (who) heartbeat(who, opts);
    return PASS;
  }
  const target = resolve(cwd, args[field] as string);
  const scratch = judgePath(target, cwd, ctx);
  if (scratch.kind === "refuse") {
    return { decision: "deny", reason: scratch.message };
  }
  if (!who) return PASS;
  const v = guard(target, who, { ...opts, cwd });
  return v.kind === "deny" ? { decision: "deny", reason: v.message } : PASS;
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
