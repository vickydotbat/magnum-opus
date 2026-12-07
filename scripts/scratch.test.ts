// Checks hermetic's scratch folders: each session gets its own folder under
// the temp root, TMPDIR points at it, and a write straight into a shared temp
// folder, or into another session's folder, is refused. Every test uses its
// own temp root, so none writes to the real shared folders.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  judgeCommand,
  judgePath,
  MARK,
  start,
} from "../plugins/hermetic/lib/scratch.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "plugins", "hermetic");
const runTs = join(plugin, "lib", "run-ts");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-scratch.")));
after(() => rmSync(scratch, { recursive: true, force: true }));

let n = 0;
// A fresh temp root standing in for /tmp.
function tmpRoot(): string {
  const t = join(scratch, `t${n++}`);
  mkdirSync(t);
  return t;
}

function hook(
  script: string,
  input: unknown,
  env: Record<string, string>,
  args: string[] = [],
) {
  const r = spawnSync(
    runTs,
    ["--hook", join(plugin, "hooks", script), ...args],
    {
      input: JSON.stringify(input),
      encoding: "utf8",
      env: { ...process.env, ...env },
      timeout: 20000,
    },
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}

const claudeStart = (tmp: string, envFile: string, session: string) =>
  hook("scratch.ts", {
    hook_event_name: "SessionStart",
    session_id: session,
    source: "startup",
    cwd: scratch,
  }, { TMPDIR: tmp, CLAUDE_ENV_FILE: envFile });

const claudeTool = (
  tmp: string,
  session: string,
  tool_name: string,
  tool_input: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) =>
  hook("scratch.ts", {
    hook_event_name: "PreToolUse",
    session_id: session,
    cwd: scratch,
    tool_name,
    tool_input,
    ...extra,
  }, { TMPDIR: tmp }).hookSpecificOutput;

test("a session starts and runs mktemp; the file sits inside the session's own folder", () => {
  const tmp = tmpRoot();
  const envFile = join(scratch, `env${n++}`);
  writeFileSync(envFile, "");
  claudeStart(tmp, envFile, "s1");
  const r = spawnSync("sh", ["-c", `. "$1" && mktemp`, "sh", envFile], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", TMPDIR: tmp },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(dirname(r.stdout.trim()), join(tmp, "s1"));
});

test("an agent writes a file straight into the shared temp folder; the write is refused and names the session's folder", () => {
  const tmp = tmpRoot();
  const target = join(tmp, "plan-msg.txt");
  const out = claudeTool(tmp, "s1", "Write", {
    file_path: target,
    content: "x",
  });
  assert.equal(out?.permissionDecision, "deny");
  assert.match(
    out?.permissionDecisionReason ?? "",
    new RegExp(join(tmp, "s1")),
  );
  assert.equal(existsSync(target), false);
});

test("an agent writes into another session's folder; the write is refused", () => {
  const tmp = tmpRoot();
  assert.ok(start("s2", tmp));
  const out = claudeTool(tmp, "s1", "Edit", {
    file_path: join(tmp, "s2", "notes.md"),
  });
  assert.equal(out?.permissionDecision, "deny");
});

test("a subagent's write into its own session's folder passes", () => {
  const tmp = tmpRoot();
  assert.ok(start("s1", tmp));
  const out = claudeTool(tmp, "s1", "Write", {
    file_path: join(tmp, "s1", "draft.md"),
    content: "x",
  }, { agent_id: "a1", agent_type: "general-purpose" });
  assert.equal(out?.permissionDecision, undefined);
});

test("under Antigravity's event form, a write to the shared temp folder is denied", () => {
  const tmp = tmpRoot();
  const event = (name: string, args: Record<string, unknown>) =>
    hook(
      "antigravity.ts",
      {
        conversationId: "c1",
        cwd: scratch,
        toolCall: { name, args },
      },
      { TMPDIR: tmp },
      ["PreToolUse"],
    );
  const write = event("write_to_file", {
    TargetFile: join(tmp, "plan-msg.txt"),
    CodeContent: "x",
  });
  assert.equal(write.decision, "deny");
  assert.match(write.reason ?? "", new RegExp(join(tmp, "c1")));
  const shell = event("run_command", {
    CommandLine: `echo x > ${join(tmp, "plan-msg.txt")}`,
    Cwd: scratch,
  });
  assert.equal(shell.decision, "deny");
  const own = event("replace_file_content", {
    TargetFile: join(tmp, "c1", "draft.md"),
  });
  assert.equal(own.decision, "ask");
});

test("a second session start, as on resume or from a nested session, neither nests the folder nor adds a second line", () => {
  const tmp = tmpRoot();
  const envFile = join(scratch, `env${n++}`);
  writeFileSync(envFile, "");
  claudeStart(tmp, envFile, "s1");
  claudeStart(tmp, envFile, "s1");
  claudeStart(join(tmp, "s1"), envFile, "s1");
  assert.equal(existsSync(join(tmp, "s1", "s1")), false);
  const lines = readFileSync(envFile, "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 1, lines.join("\n"));
  claudeStart(join(tmp, "s1"), envFile, "s9");
  assert.ok(existsSync(join(tmp, "s9", MARK)));
});

test("a session folder that is a link, or a temp root with a space, is handled safely", () => {
  const tmp = tmpRoot();
  mkdirSync(join(tmp, "elsewhere"));
  symlinkSync(join(tmp, "elsewhere"), join(tmp, "s1"));
  assert.equal(start("s1", tmp, join(scratch, `env${n++}`)), null);
  const spaced = join(tmpRoot(), "a b");
  mkdirSync(spaced);
  const envFile = join(scratch, `env${n++}`);
  claudeStart(spaced, envFile, "s1");
  const r = spawnSync("sh", ["-c", `. "$1" && mktemp`, "sh", envFile], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" },
  });
  assert.equal(dirname(r.stdout.trim()), join(spaced, "s1"));
});

test("where the shell cannot write the session's folder, as under a sandbox, TMPDIR stays as it was and mktemp works", () => {
  const tmp = tmpRoot();
  const envFile = join(scratch, `env${n++}`);
  claudeStart(tmp, envFile, "s1");
  chmodSync(join(tmp, "s1"), 0o500);
  const r = spawnSync("sh", [
    "-c",
    `. "$1" && mktemp && echo "$TMPDIR"`,
    "sh",
    envFile,
  ], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", TMPDIR: tmp },
  });
  chmodSync(join(tmp, "s1"), 0o700);
  assert.equal(r.status, 0, r.stderr);
  const [made, dir] = r.stdout.trim().split("\n");
  assert.equal(dirname(made ?? ""), tmp);
  assert.equal(dir, tmp);
});

test("a session id that is not one folder name makes nothing and refuses nothing", () => {
  const tmp = tmpRoot();
  assert.equal(start("../x", tmp), null);
  assert.equal(
    judgePath(join(tmp, "a.txt"), scratch, { session: "../x", tmp }).kind,
    "pass",
  );
});

test("a path that reaches a shared temp folder through .. or a link is refused", () => {
  const tmp = tmpRoot();
  const own = start("s1", tmp) ?? "";
  symlinkSync(tmp, join(own, "up"));
  const ctx = { session: "s1", tmp };
  for (const p of [join(own, "..", "plan.txt"), join(own, "up", "plan.txt")]) {
    assert.equal(judgePath(p, scratch, ctx).kind, "refuse", p);
  }
  assert.equal(judgePath("../plan.txt", own, ctx).kind, "refuse");
});

test("a folder in the temp root that no session owns, and the session's own, pass", () => {
  const tmp = tmpRoot();
  mkdirSync(join(tmp, "build-1"));
  const ctx = { session: "s1", tmp };
  assert.equal(judgePath(join(tmp, "build-1", "x"), scratch, ctx).kind, "pass");
  assert.equal(judgePath(join(tmp, "s1", "a", "b"), scratch, ctx).kind, "pass");
  assert.equal(judgePath(join(scratch, "x"), scratch, ctx).kind, "pass");
});

test("a shell write into a shared temp folder is refused, and a read, a descriptor or an expanded path passes", () => {
  const tmp = tmpRoot();
  const ctx = { session: "s1", tmp };
  const t = (s: string) => s.replaceAll("T", tmp);
  for (
    const c of [
      "echo x > T/a",
      "echo x >> T/a",
      "echo x &> T/a",
      "echo x 2> T/a",
      "echo x >| T/a",
      "> T/a",
      "echo x | tee T/a",
      "echo x | tee -a T/s1/ok T/a",
      "cd T && echo x > plan.txt",
      "sh -c 'echo x > T/a'",
      "timeout 5 sh -c 'echo x >T/a'",
      "rtk proxy sh -c 'echo x > T/a'",
      "rtk err sh -c 'echo x > T/a'",
      "rtk run -c 'echo x > T/a'",
    ]
  ) {
    assert.equal(judgeCommand(t(c), scratch, ctx).kind, "refuse", c);
  }
  for (
    const c of [
      "cat < T/a",
      "cat <<< T/a",
      "echo x 2>&1",
      "echo x > /dev/null",
      'echo x > "$TMPDIR/a"',
      "echo x > T/s1/a",
      "echo x | tee T/s1/a",
      "echo T/a",
      "cp a T/a",
      "echo '$(echo x > T/a)'",
      "git commit -m 'use `echo x > T/a`'",
    ]
  ) {
    assert.equal(judgeCommand(t(c), scratch, ctx).kind, "pass", c);
  }
});

test("a refusal's other steer, a folder from mktemp -d, can be followed where the session's folder cannot be written", () => {
  const tmp = tmpRoot();
  const ctx = { session: "s1", tmp };
  const v = judgePath(join(tmp, "a"), scratch, ctx);
  assert.ok(v.kind === "refuse" && v.message.includes("mktemp -d"));
  const made = spawnSync("mktemp", ["-d"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", TMPDIR: tmp },
  }).stdout.trim();
  assert.equal(judgePath(join(made, "a"), scratch, ctx).kind, "pass");
});

test("a refusal makes the session's folder, so the steer can be followed", () => {
  const tmp = tmpRoot();
  const v = judgePath(join(tmp, "a"), scratch, { session: "s3", tmp });
  assert.equal(v.kind, "refuse");
  assert.ok(existsSync(join(tmp, "s3", MARK)));
});

test("a cd inside a subshell does not move the writes after it", () => {
  const tmp = tmpRoot();
  const ctx = { session: "s1", tmp };
  for (
    const c of ["(cd T); echo x > plan.txt", "(cd T && ls); echo x > out.txt"]
  ) {
    assert.equal(
      judgeCommand(c.replaceAll("T", tmp), scratch, ctx).kind,
      "pass",
      c,
    );
  }
});

test("a write inside a command substitution, or an open for read and write, is refused", () => {
  const tmp = tmpRoot();
  const ctx = { session: "s1", tmp };
  for (
    const c of [
      "echo $(echo x > T/a)",
      'echo "$(echo x > T/a)"',
      "echo `echo x > T/a`",
      "cat <> T/a",
    ]
  ) {
    assert.equal(
      judgeCommand(c.replaceAll("T", tmp), scratch, ctx).kind,
      "refuse",
      c,
    );
  }
});

test("wrapped, subshell-newline, failed-cd and symlink escapes are caught", () => {
  const tmp = tmpRoot();
  const ctx = { session: "s1", tmp };
  const s2 = start("s2", tmp) as string;
  assert.equal(
    judgeCommand(`sh -c -- 'echo x > ${tmp}/a'`, scratch, ctx).kind,
    "refuse",
  );
  assert.equal(
    judgeCommand(`echo $(grep '(' f) > ${tmp}/a`, scratch, ctx).kind,
    "refuse",
  );
  assert.equal(
    judgeCommand(`(cd ${tmp}\n); echo x > plan.txt`, scratch, ctx).kind,
    "pass",
  );
  assert.equal(
    judgeCommand(`cd ${tmp}/does-not-exist; echo x > a.txt`, tmp, ctx).kind,
    "refuse",
  );
  // A dangling symlink inside s1's folder pointing straight into tmp is refused.
  const s1 = start("s1", tmp) as string;
  symlinkSync(join(tmp, "escaped"), join(s1, "dangling"));
  assert.equal(judgePath(join(s1, "dangling"), scratch, ctx).kind, "refuse");
  // A pre-existing symlink at the session's folder pointing to s2 is refused.
  symlinkSync(s2, join(tmp, "bad"));
  assert.equal(
    judgePath(join(s2, "file.txt"), scratch, { session: "bad", tmp }).kind,
    "refuse",
  );
});

test("Slice 1: mkdir+cd tracking passes created paths and -p ancestors, and leaves dir unchanged across || or uncreated dirs", () => {
  const tmp = tmpRoot();
  const ctx = { session: "s1", tmp };
  assert.equal(
    judgeCommand(
      `mkdir -p ${tmp}/sim/sub && cd ${tmp}/sim/sub && echo x > f`,
      tmp,
      ctx,
    ).kind,
    "pass",
  );
  assert.equal(
    judgeCommand(`mkdir -p ${tmp}/a/b && cd ${tmp}/a && echo x > f`, tmp, ctx)
      .kind,
    "pass",
  );
  assert.equal(
    judgeCommand(`mkdir ${tmp}/a || cd ${tmp}/a && echo x > f`, tmp, ctx).kind,
    "refuse",
  );
  assert.equal(
    judgeCommand(`cd ${tmp}/missing && echo x > f`, tmp, ctx).kind,
    "refuse",
  );
});

test("nested $(...), $((...)), and escaped \\$ substitutions are handled", () => {
  const tmp = tmpRoot();
  const ctx = { session: "s1", tmp };
  assert.equal(judgeCommand("echo $((1 + 2))", tmp, ctx).kind, "pass");
  assert.equal(
    judgeCommand(`echo $(( $(echo hi > ${tmp}/bad) + 1 ))`, tmp, ctx).kind,
    "refuse",
  );
  assert.equal(
    judgeCommand(`echo "$(echo 'a)b' $(echo hi > ${tmp}/bad))"`, tmp, ctx).kind,
    "refuse",
  );
  assert.equal(
    judgeCommand(`echo "\\$(echo hi > ${tmp}/bad)"`, tmp, ctx).kind,
    "pass",
  );
  assert.equal(
    judgeCommand(`echo "it's $(echo hi > ${tmp}/bad)"`, tmp, ctx).kind,
    "refuse",
  );
  assert.equal(
    judgeCommand(`echo "\\\\$(echo hi > ${tmp}/bad)"`, tmp, ctx).kind,
    "refuse",
  );
  assert.equal(
    judgeCommand(`echo '$(echo hi > ${tmp}/bad)'$HOME`, tmp, ctx).kind,
    "pass",
  );
  assert.equal(
    judgeCommand(`echo $((echo hi > ${tmp}/bad) && echo ok)`, tmp, ctx).kind,
    "refuse",
  );
});
