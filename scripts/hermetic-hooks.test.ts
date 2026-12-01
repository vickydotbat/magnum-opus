// Checks hermetic's hook adapters for Claude Code and Antigravity end to end:
// each runs through lib/run-ts as the agent runs it, reads a real event shape,
// and answers in that agent's own output form.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { claim, holderOf } from "../plugins/hermetic/lib/lease.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "plugins", "hermetic");
const runTs = join(plugin, "lib", "run-ts");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-hooks.")));
const children: number[] = [];
after(() => {
  for (const pid of children) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  rmSync(scratch, { recursive: true, force: true });
});
process.env.XDG_STATE_HOME = join(scratch, "state");
const emptyConfig = join(scratch, "gitconfig");
writeFileSync(emptyConfig, "");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
});
const ok = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  return (r.stdout ?? "").trim();
};
let n = 0;
function repo() {
  const top = join(scratch, `r${n++}`);
  ok(scratch, "init", "-q", "-b", "main", top);
  writeFileSync(join(top, "README.md"), "one\n");
  ok(top, "add", "-A");
  ok(top, "commit", "-q", "-m", "init");
  for (const b of ["a", "b"]) {
    ok(top, "worktree", "add", "-q", "-b", b, join(".worktrees", b));
  }
  return {
    top,
    a: join(top, ".worktrees", "a"),
    b: join(top, ".worktrees", "b"),
  };
}
function otherAgent(): number {
  const c = spawn("sleep", ["120"], { stdio: "ignore" });
  children.push(c.pid as number);
  return c.pid as number;
}

// Runs a hook as an agent does: through a shell, from the plugin folder, with
// the event on stdin. The shell stays between this test and the hook, as the
// agent's own shell may, so the lease must name this test's process.
function hook(script: string, event: unknown, ...args: string[]) {
  const input = typeof event === "string" ? event : JSON.stringify(event);
  const cmd = [runTs, "--hook", join(plugin, "hooks", script), ...args]
    .map((a) => `'${a}'`).join(" ");
  const r = spawnSync("sh", ["-c", `${cmd}; true`], {
    cwd: plugin,
    input,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  const out = (r.stdout ?? "").trim();
  return out ? JSON.parse(out) as Record<string, unknown> : null;
}
let s = 0;
const sid = () => `session-${s++}`;
const claude = (
  session: string | undefined,
  cwd: string,
  tool: string,
  input: Record<string, unknown>,
  extra = {},
) => ({
  ...(session === undefined ? {} : { session_id: session }),
  transcript_path: join(scratch, "t.jsonl"),
  cwd,
  hook_event_name: "PreToolUse",
  tool_name: tool,
  tool_input: input,
  ...extra,
});
const denied = (out: Record<string, unknown> | null) => {
  const h = out?.hookSpecificOutput as Record<string, unknown> | undefined;
  assert.equal(h?.permissionDecision, "deny", JSON.stringify(out));
  return String(h?.permissionDecisionReason);
};

test("Claude Code: a Write in the main checkout is denied, and one in a free worktree binds the session under the agent's pid", () => {
  const { top, a } = repo();
  const session = sid();
  const reason = denied(
    hook(
      "write-guard.ts",
      claude(session, top, "Write", {
        file_path: join(top, "x.txt"),
        content: "x",
      }),
    ),
  );
  assert.ok(reason.includes(top), reason);
  assert.equal(
    hook(
      "write-guard.ts",
      claude(session, top, "Edit", {
        file_path: join(a, "README.md"),
        old_string: "one",
        new_string: "two",
      }),
    ),
    null,
  );
  const held = holderOf(a);
  assert.equal(held?.session, session);
  assert.equal(held?.pid, process.pid);
});

test("Claude Code: a subagent's write in its parent's worktree passes, and a NotebookEdit in a sibling is denied", () => {
  const { a, b } = repo();
  const session = sid();
  assert.equal(claim(a, { session, pid: process.pid }).kind, "claimed");
  const sub = { agent_id: "a1", agent_type: "general-purpose" };
  assert.equal(
    hook(
      "write-guard.ts",
      claude(session, a, "Write", {
        file_path: join(a, "sub.txt"),
        content: "s",
      }, sub),
    ),
    null,
  );
  const reason = denied(
    hook(
      "write-guard.ts",
      claude(session, a, "NotebookEdit", {
        notebook_path: join(b, "n.ipynb"),
        new_source: "",
      }),
    ),
  );
  assert.ok(reason.includes(a), reason);
});

test("Claude Code: any tool call refreshes the session's lease, so it lasts across turns", () => {
  const { a } = repo();
  const session = sid();
  const t0 = Date.now() - 9 * 60 * 1000;
  assert.equal(
    claim(a, { session, pid: process.pid }, { now: t0 }).kind,
    "claimed",
  );
  assert.equal(
    hook(
      "write-guard.ts",
      claude(session, a, "Read", { file_path: join(a, "README.md") }),
    ),
    null,
  );
  const lease = holderOf(a);
  assert.ok(lease && lease.updated > t0 + 60 * 1000, JSON.stringify(lease));
});

test("Claude Code: a Bash command into a sibling worktree is denied by the command guard", () => {
  const { a } = repo();
  const session = sid();
  assert.equal(claim(a, { session, pid: process.pid }).kind, "claimed");
  const reason = denied(
    hook(
      "main-checkout.ts",
      claude(session, a, "Bash", { command: "rm -rf ../b/README.md" }),
    ),
  );
  assert.ok(reason.includes(a), reason);
  assert.equal(
    hook(
      "main-checkout.ts",
      claude(session, a, "Bash", { command: "rm -f README.md" }),
    ),
    null,
  );
});

test("Claude Code: SessionEnd frees the session's worktree", () => {
  const { a } = repo();
  const session = sid();
  assert.equal(claim(a, { session, pid: process.pid }).kind, "claimed");
  assert.equal(
    hook("session-end.ts", {
      session_id: session,
      cwd: a,
      hook_event_name: "SessionEnd",
      reason: "other",
    }),
    null,
  );
  assert.equal(holderOf(a), null);
});

test("Claude Code: an unreadable event, or one with no session_id, fails open", () => {
  const { top } = repo();
  for (
    const script of ["write-guard.ts", "main-checkout.ts", "session-end.ts"]
  ) {
    assert.equal(hook(script, "{not json"), null);
  }
  assert.equal(
    hook(
      "write-guard.ts",
      claude(undefined, top, "Write", { file_path: join(top, "x.txt") }),
    ),
    null,
  );
});

test("Claude Code: outside any repository a write passes", () => {
  const dir = join(scratch, "plain");
  assert.equal(
    hook(
      "write-guard.ts",
      claude(sid(), scratch, "Write", { file_path: join(dir, "x.txt") }),
    ),
    null,
  );
});

const agy = (
  conversationId: string | undefined,
  cwd: string,
  name: string,
  args: Record<string, unknown>,
) => ({
  ...(conversationId === undefined ? {} : { conversationId }),
  cwd,
  workspacePaths: [cwd],
  hookEventName: "PreToolUse",
  toolCall: { id: "toolu_01", name, args },
  stepIdx: 1,
});

test("Antigravity: write_to_file in the main checkout is denied, and in a free worktree passes as ask and binds the session", () => {
  const { top, a } = repo();
  const session = sid();
  const out = hook(
    "antigravity.ts",
    agy(session, top, "write_to_file", {
      TargetFile: join(top, "x.txt"),
      CodeContent: "x",
    }),
    "PreToolUse",
  );
  assert.equal(out?.decision, "deny", JSON.stringify(out));
  assert.ok(String(out?.reason).includes(top));
  assert.deepEqual(
    hook(
      "antigravity.ts",
      agy(session, top, "edit_file", { Path: join(a, "README.md") }),
      "PreToolUse",
    ),
    { decision: "ask" },
  );
  assert.equal(holderOf(a)?.session, session);
  assert.equal(holderOf(a)?.pid, process.pid);
});

test("Antigravity: run_command is judged in its Cwd, and a branch switch in the main checkout is rewritten", () => {
  const { top, a } = repo();
  const session = sid();
  assert.equal(claim(a, { session, pid: process.pid }).kind, "claimed");
  const out = hook(
    "antigravity.ts",
    agy(session, top, "run_command", {
      CommandLine: "rm ../b/README.md",
      Cwd: a,
    }),
    "PreToolUse",
  );
  assert.equal(out?.decision, "deny", JSON.stringify(out));
  const fresh = repo();
  const sw = hook(
    "antigravity.ts",
    agy(sid(), fresh.top, "run_command", {
      CommandLine: "git switch -c feature",
    }),
    "PreToolUse",
  );
  assert.equal(sw?.decision, "ask", JSON.stringify(sw));
  const cmd = String(
    (sw?.overwrite as Record<string, unknown> | undefined)?.CommandLine,
  );
  assert.ok(cmd.includes("worktree add"), cmd);
});

test("Antigravity: another live session's worktree is refused, naming it", () => {
  const { top, b } = repo();
  const pid = otherAgent();
  assert.equal(claim(b, { session: "holder", pid }).kind, "claimed");
  const out = hook(
    "antigravity.ts",
    agy(sid(), top, "write_to_file", { TargetFile: join(b, "x.txt") }),
    "PreToolUse",
  );
  assert.equal(out?.decision, "deny");
  assert.ok(String(out?.reason).includes("holder"));
});

test("Antigravity: an unreadable event or a missing conversationId passes as ask; SessionStart answers {}", () => {
  const { top } = repo();
  assert.deepEqual(hook("antigravity.ts", "{not json", "PreToolUse"), {
    decision: "ask",
  });
  assert.deepEqual(
    hook(
      "antigravity.ts",
      agy(undefined, top, "write_to_file", { TargetFile: join(top, "x") }),
      "PreToolUse",
    ),
    { decision: "ask" },
  );
  assert.deepEqual(
    hook("antigravity.ts", {
      conversationId: sid(),
      cwd: top,
      hookEventName: "SessionStart",
    }, "SessionStart"),
    {},
  );
  assert.deepEqual(hook("antigravity.ts", "{not json", "SessionStart"), {});
});

// The hook files each agent reads: Claude Code's hooks/hooks.json, and the
// hooks.json at the plugin root that Antigravity loads.
const events = (f: string) => {
  const j = JSON.parse(readFileSync(join(plugin, f), "utf8")) as Record<
    string,
    Record<string, unknown>
  >;
  return f === "hooks.json"
    ? Object.values(j).flatMap((h) => Object.keys(h))
    : Object.keys(j.hooks ?? {});
};

test("each agent's hook file wires every tool call and session start, and Claude Code's its session end, never a Stop", () => {
  assert.ok(
    existsSync(join(plugin, "hooks.json")),
    "no Antigravity hooks.json at the plugin root",
  );
  const c = events(join("hooks", "hooks.json"));
  for (const e of ["PreToolUse", "SessionStart", "SessionEnd"]) {
    assert.ok(c.includes(e), `Claude Code lacks ${e}`);
  }
  const a = events("hooks.json");
  for (const e of ["PreToolUse", "SessionStart"]) {
    assert.ok(a.includes(e), `Antigravity lacks ${e}`);
  }
  assert.ok(!c.includes("Stop") && !a.includes("Stop"));
  const claudeHooks = JSON.parse(
    readFileSync(join(plugin, "hooks", "hooks.json"), "utf8"),
  ).hooks.PreToolUse as { matcher?: string }[];
  assert.ok(
    claudeHooks.some((h) => !h.matcher || h.matcher === "*"),
    "no Claude Code PreToolUse hook on every tool",
  );
  const agyHooks = Object.values(
    JSON.parse(readFileSync(join(plugin, "hooks.json"), "utf8")) as Record<
      string,
      { PreToolUse?: { matcher?: string }[] }
    >,
  )
    .flatMap((h) => h.PreToolUse ?? []);
  assert.ok(
    agyHooks.some((h) => !h.matcher || h.matcher === "*"),
    "no Antigravity PreToolUse hook on every tool",
  );
});
