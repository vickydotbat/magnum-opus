// Antigravity adapter for magnum-opus: judges run_command with the
// commit-title PreToolUse guard, answering {"decision":"deny"} with the steer
// or {"decision":"ask"} to leave the call to Antigravity's permission flow.
import { resolve } from "node:path";
import process from "node:process";
import { decide } from "../lib/commit-title-pretool.ts";

type Event = {
  cwd?: unknown;
  toolCall?: { name?: unknown; args?: Record<string, unknown> };
};

const name = process.argv[2] ?? "";
const PASS = name === "PreToolUse" ? { decision: "ask" } : {};

function answer(event: Event): unknown {
  if (name !== "PreToolUse") return PASS;
  const cwd = typeof event.cwd === "string" ? event.cwd : process.cwd();
  const tool = String(event.toolCall?.name ?? "");
  const args = event.toolCall?.args ?? {};
  if (tool === "run_command" && typeof args.CommandLine === "string") {
    const dir = typeof args.Cwd === "string" && args.Cwd
      ? resolve(cwd, args.Cwd)
      : cwd;
    const v = decide(args.CommandLine, dir);
    if (v.kind === "refuse") return { decision: "deny", reason: v.message };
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
