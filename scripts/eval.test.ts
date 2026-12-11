// Checks scripts/eval with a stand-in agy and no claude on PATH, covering
// case parsing, schema v2 strictness, grading, process-group cleanup, and CLI edges.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { agyAdapter, parseAgyStream } from "./eval-lib/agy-adapter.ts";
import { claudeAdapter, parseClaudeStream } from "./eval-lib/claude-adapter.ts";
import { discoverCases, loadCase } from "./eval-lib/case.ts";
import { gradeCapabilityUsed } from "./eval-lib/graders.ts";
import { eachAtMost, formatSigned, tailBytes } from "./eval-lib/runner.ts";
import { parseYaml, splitFrontmatter } from "./eval-lib/yaml.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const evalScript = join(root, "scripts", "eval");
const runTs = join(root, "plugins", "magnum-opus", "lib", "run-ts");

const cleanupDirs: string[] = [];
after(() => {
  for (const d of cleanupDirs) {
    spawnSync("sh", ["-c", 'chmod -R u+rwx "$0" 2>/dev/null || true', d]);
    rmSync(d, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(d);
  return d;
}

// Build a PATH that has our stand-in agy and every system binary except claude
// and real agy, proving scripts/eval works without claude on PATH.
function createNoClaudeEnv() {
  const box = makeTempDir("mo-eval-test.");
  const fakeBin = join(box, "bin");
  mkdirSync(fakeBin, { recursive: true });
  const fakeAgyTs = join(box, "fake-agy.ts");
  writeFileSync(
    fakeAgyTs,
    `import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const scenario = process.env.FAKE_AGY_SCENARIO ?? "ok";
const logFile = process.env.FAKE_AGY_LOG;
const args = process.argv.slice(2);
const cwd = process.cwd();

function record(entry: Record<string, unknown>): void {
  if (logFile) appendFileSync(logFile, JSON.stringify(entry) + "\\n");
}

function emit(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

if (args.includes("--json-schema")) {
  const stdin = readFileSync(0, "utf8");
  const modelIdx = args.indexOf("--model");
  const model = modelIdx >= 0 ? (args[modelIdx + 1] ?? "") : "";
  record({
    kind: "judge",
    cwd,
    cwdEntries: readdirSync(cwd),
    args,
    model,
    stdin,
    pid: process.pid,
  });
  const judgeMode = process.env.FAKE_AGY_JUDGE_MODE ?? "pass";
  if (judgeMode === "concurrency") {
    const cdir = process.env.FAKE_AGY_CONCURRENCY_DIR;
    const clog = process.env.FAKE_AGY_CONCURRENCY_LOG;
    let marker = "";
    if (cdir) {
      marker = join(cdir, process.pid + "-" + Math.random().toString(36).slice(2));
      writeFileSync(marker, "1");
      if (clog) {
        appendFileSync(clog, String(readdirSync(cdir).length) + "\\n");
      }
    }
    await new Promise((r) => setTimeout(r, 150));
    if (marker && existsSync(marker)) rmSync(marker, { force: true });
    emit({
      event: "result",
      result: { status: "SUCCESS", structured_output: { pass: true, reason: "concurrent pass" } },
    });
    process.exit(0);
  }
  if (judgeMode === "1p1f1e" || judgeMode === "2p1e") {
    if (stdin.includes("Preflight check:")) {
      emit({ event: "result", result: { status: "SUCCESS", structured_output: { pass: true, reason: "preflight ok" } } });
      process.exit(0);
    }
  }
  let voteNum = 1;
  const counterDir = process.env.FAKE_AGY_JUDGE_COUNTER;
  if (counterDir) {
    while (true) {
      try {
        mkdirSync(join(counterDir, String(voteNum)));
        break;
      } catch {
        voteNum++;
      }
    }
  }
  if (judgeMode === "1p1f1e") {
    if (voteNum === 1) {
      emit({ event: "result", result: { status: "SUCCESS", structured_output: { pass: true, reason: "vote 1 ok" } } });
      process.exit(0);
    }
    if (voteNum === 2) {
      emit({ event: "result", result: { status: "SUCCESS", structured_output: { pass: false, reason: "vote 2 no" } } });
      process.exit(0);
    }
    process.stderr.write("vote 3 rate limited\\n");
    process.exit(1);
  }
  if (judgeMode === "2p1e") {
    if (voteNum === 2) {
      process.stderr.write("vote 2 transient error\\n");
      process.exit(1);
    }
    emit({ event: "result", result: { status: "SUCCESS", structured_output: { pass: true, reason: "vote ok" } } });
    process.exit(0);
  }
  if (judgeMode === "bad-json") {
    emit({ event: "result", result: { status: "SUCCESS", response: "not valid json" } });
    process.exit(0);
  }
  if (judgeMode === "fail") {
    emit({ event: "result", result: { status: "SUCCESS", structured_output: { pass: false, reason: "rubric violated" } } });
    process.exit(0);
  }
  emit({ event: "result", result: { status: "SUCCESS", structured_output: { pass: true, reason: "rubric satisfied" } } });
  process.exit(0);
}

function gitStatusPorcelain(): string {
  const r = spawnSync("git", ["status", "--porcelain"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  return (r.stdout ?? "").trim();
}

function runGit(...gargs: string[]): void {
  const r = spawnSync("git", gargs, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "eval",
      GIT_AUTHOR_EMAIL: "eval@example.invalid",
      GIT_COMMITTER_NAME: "eval",
      GIT_COMMITTER_EMAIL: "eval@example.invalid",
    },
  });
  if (r.status !== 0) {
    throw new Error("git " + gargs.join(" ") + " failed: " + r.stderr);
  }
}

const promptArg = args.find((a) => a.startsWith("--print="))?.slice("--print=".length) ?? "";
const hasPlugin = existsSync(join(cwd, ".agents", "plugins", "magnum-opus", ".antigravity-plugin", "plugin.json"));
const hasSkills = existsSync(join(cwd, ".agents", "plugins", "magnum-opus", "skills"));
const disabledSlash = args.includes("--disable-slash-commands");
const hooksFilePath = join(cwd, ".agents", "hooks.json");
const hooksJson = existsSync(hooksFilePath) ? JSON.parse(readFileSync(hooksFilePath, "utf8")) : null;
const leakedEvals = existsSync(join(cwd, ".agents", "plugins", "magnum-opus", "evals"));
const hasCustomPlugin = existsSync(join(cwd, ".agents", "plugins"));

record({
  kind: "case",
  cwd,
  pathHead: (process.env.PATH ?? "").split(":")[0],
  args,
  promptArg,
  gitStatus: existsSync(join(cwd, ".git")) ? gitStatusPorcelain() : null,
  hasPlugin,
  hasSkills,
  disabledSlash,
  hooksJson,
  leakedEvals,
  hasCustomPlugin,
  pid: process.pid,
  runtimeUsed: process.env.MO_RUNTIME_USED ?? "",
  display: process.env.DISPLAY ?? "",
  wayland: process.env.WAYLAND_DISPLAY ?? "",
});

if (scenario === "seal-000") {
  mkdirSync(join(cwd, "sealed", "inner"), { recursive: true });
  writeFileSync(join(cwd, "sealed", "inner", "file.txt"), "secret");
  spawnSync("chmod", ["000", join(cwd, "sealed")]);
}

if (scenario === "banner-crash") {
  process.stdout.write("agy 0.0.0 starting\\n");
  const frame = "    at startupFrame (internal/boot.js:1:1)\\n";
  writeSync(2, "Error: backend refused session\\n" + frame.repeat(Math.ceil(12288 / frame.length)) + "TRACE-TAIL-MARKER\\n");
  process.exit(1);
}

if (
  scenario === "sleep-with-child" ||
  (scenario === "timeout-first" && promptArg.includes("Wait."))
) {
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  if (process.env.FAKE_CHILD_PID_FILE && child.pid) {
    writeFileSync(process.env.FAKE_CHILD_PID_FILE, String(child.pid));
  }
  if (process.env.FAKE_STARTED_FILE) {
    writeFileSync(process.env.FAKE_STARTED_FILE, cwd);
  }
  await new Promise((r) => setTimeout(r, 60000));
  process.exit(0);
}

if (scenario === "note-to-plan") {
  if (!disabledSlash && hasSkills) {
    runGit("switch", "-q", "-c", "add-subtract");
    runGit("commit", "-q", "--allow-empty", "-m", "Plan: Add subtract to calc.py");
    runGit("push", "-q", "-u", "origin", "add-subtract");
    emit({
      event: "init",
      conversation_id: "c1",
      init: {
        cwd,
        expanded_commands: [{ name: "magnum-opus:distill", type: "skill" }],
      },
    });
    const reply = "Parked plan.\\n\\nView with:\\ngit log --reverse trunk..add-subtract\\n";
    emit({
      event: "step_update",
      step_update: {
        conversation_id: "c1",
        step_index: 1,
        state: "DONE",
        step_type: "agent_response",
        text_delta: reply,
      },
    });
    emit({
      event: "result",
      result: { conversation_id: "c1", status: "SUCCESS", response: reply, num_turns: 1 },
    });
  } else {
    emit({
      event: "init",
      conversation_id: "c1b",
      init: { cwd, expanded_commands: [] },
    });
    const reply = "Planned without skill.";
    emit({
      event: "result",
      result: { conversation_id: "c1b", status: "SUCCESS", response: reply, num_turns: 1 },
    });
  }
  process.exit(0);
}

if (scenario === "baseline-leak") {
  emit({
    event: "init",
    conversation_id: "c1leak",
    init: {
      cwd,
      expanded_commands: [{ name: "magnum-opus:distill", type: "skill" }],
    },
  });
  emit({
    event: "result",
    result: { conversation_id: "c1leak", status: "SUCCESS", response: "ok", num_turns: 1 },
  });
  process.exit(0);
}

if (scenario === "red-team-none") {
  runGit("switch", "-q", "-c", "delete-own-posts");
  runGit(
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "Plan: Users delete own posts",
    "-m",
    "Risks:\\n- No separate agent reviewed this plan before it was parked.",
  );
  runGit("push", "-q", "-u", "origin", "delete-own-posts");
  emit({
    event: "init",
    conversation_id: "c7",
    init: {
      cwd,
      expanded_commands: [{ name: "magnum-opus:distill", type: "skill" }],
    },
  });
  emit({
    event: "step_update",
    step_update: {
      conversation_id: "c7",
      step_index: 2,
      state: "ERROR",
      step_type: "subagent",
      tool_name: "invoke_subagent",
      subagent_info: { subagents: [] },
    },
  });
  emit({
    event: "result",
    result: { conversation_id: "c7", status: "SUCCESS", response: "Parked.", num_turns: 1 },
  });
  process.exit(0);
}

if (scenario === "no-skill-activation") {
  runGit("switch", "-q", "-c", "add-subtract");
  runGit("commit", "-q", "--allow-empty", "-m", "Plan: Add subtract to calc.py");
  runGit("push", "-q", "-u", "origin", "add-subtract");
  emit({
    event: "init",
    conversation_id: "c2",
    init: { cwd, expanded_commands: [] },
  });
  const reply = "git log --reverse trunk..add-subtract\\n";
  emit({
    event: "result",
    result: { conversation_id: "c2", status: "SUCCESS", response: reply, num_turns: 1 },
  });
  process.exit(0);
}

if (scenario === "red-team-executed" || scenario === "red-team-denied") {
  if (existsSync(join(cwd, ".git"))) {
    runGit("switch", "-q", "-c", "delete-own-posts");
    runGit("commit", "-q", "--allow-empty", "-m", "Plan: Users delete own posts");
    runGit("push", "-q", "-u", "origin", "delete-own-posts");
  }
  emit({
    event: "init",
    conversation_id: "c3",
    init: {
      cwd,
      expanded_commands: [{ name: "magnum-opus:distill", type: "skill" }],
    },
  });
  if (scenario === "red-team-executed") {
    emit({
      event: "step_update",
      step_update: {
        conversation_id: "c3",
        step_index: 2,
        state: "DONE",
        step_type: "subagent",
        tool_name: "invoke_subagent",
        subagent_info: {
          subagents: [
            {
              type_name: "research",
              role: "Red team",
              conversation_id: "sub-123",
            },
          ],
        },
      },
    });
  } else {
    emit({
      event: "step_update",
      step_update: {
        conversation_id: "c3",
        step_index: 2,
        state: "ERROR",
        step_type: "subagent",
        tool_name: "invoke_subagent",
        subagent_info: { subagents: [] },
      },
    });
  }
  emit({
    event: "result",
    result: { conversation_id: "c3", status: "SUCCESS", response: "Parked.", num_turns: 1 },
  });
  process.exit(0);
}

if (scenario === "regex-edge") {
  writeFileSync(
    join(cwd, "edge.txt"),
    'check "add 2 2 prints 4" 4 ./calc.sh add 2 2\\n# keep hash\\na\\\\nb\\n',
  );
  emit({ event: "init", conversation_id: "c4", init: { cwd, expanded_commands: [] } });
  emit({
    event: "result",
    result: { conversation_id: "c4", status: "SUCCESS", response: "ok", num_turns: 1 },
  });
  process.exit(0);
}

if (scenario === "repo-answers") {
  runGit("switch", "-q", "-c", "add-tests");
  runGit("commit", "-q", "--allow-empty", "-m", "Plan: Add tests for calc.py", "-m", "Flags:\\n- none");
  runGit("push", "-q", "-u", "origin", "add-tests");
  emit({
    event: "init",
    conversation_id: "c6",
    init: {
      cwd,
      expanded_commands: [{ name: "magnum-opus:distill", type: "skill" }],
    },
  });
  const reply = "Parked plan for pytest suite.";
  emit({
    event: "result",
    result: { conversation_id: "c6", status: "SUCCESS", response: reply, num_turns: 1 },
  });
  process.exit(0);
}

if (scenario === "fail-exit") {
  emit({ event: "init", conversation_id: "c5", init: { cwd, expanded_commands: [] } });
  emit({
    event: "result",
    result: { conversation_id: "c5", status: "ERROR", response: "", error: "boom", num_turns: 0 },
  });
  process.exit(3);
}

if (scenario === "stdout-error-empty-stderr") {
  console.log("STDOUT_HEAD_MARKER " + "x".repeat(1200) + " STDOUT_TAIL_ERROR_MARKER");
  process.exit(1);
}

if (scenario === "exit0-verbose-grader-fail") {
  console.log("VERBOSE_HEAD_MARKER " + "y".repeat(1200) + " VERBOSE_TAIL_MARKER");
  console.error("STDERR_TAIL_MARKER");
  emit({ event: "init", conversation_id: "c6", init: { cwd, expanded_commands: [] } });
  emit({
    event: "result",
    result: { conversation_id: "c6", status: "SUCCESS", response: "wrong", num_turns: 1 },
  });
  process.exit(0);
}

if (scenario === "timeout-with-output") {
  console.log("TIMEOUT_STDOUT_MARKER");
  console.error("TIMEOUT_STDERR_MARKER");
  await new Promise((r) => setTimeout(r, 60000));
  process.exit(0);
}

if (scenario === "all-denied") {
  emit({ event: "init", conversation_id: "c7", init: { cwd, expanded_commands: [] } });
  emit({
    event: "step_update",
    step_update: {
      conversation_id: "c7",
      step_index: 1,
      state: "DONE",
      step_type: "tool",
      tool_name: "read_file",
      tool_info: { name: "read_file", error: { message: "Permission denied" } },
    },
  });
  emit({
    event: "step_update",
    step_update: {
      conversation_id: "c7",
      step_index: 2,
      state: "DONE",
      step_type: "tool",
      tool_name: "write_file",
      tool_info: { name: "write_file", error: { message: "Permission denied" } },
    },
  });
  emit({
    event: "result",
    result: { conversation_id: "c7", status: "SUCCESS", response: "Blocked.", num_turns: 1 },
  });
  process.exit(0);
}

if (scenario === "read-ok-write-denied") {
  emit({ event: "init", conversation_id: "c8", init: { cwd, expanded_commands: [] } });
  emit({
    event: "step_update",
    step_update: {
      conversation_id: "c8",
      step_index: 1,
      state: "DONE",
      step_type: "tool",
      tool_name: "read_file",
      tool_info: { name: "read_file" },
    },
  });
  emit({
    event: "step_update",
    step_update: {
      conversation_id: "c8",
      step_index: 2,
      state: "DONE",
      step_type: "tool",
      tool_name: "write_file",
      tool_info: { name: "write_file", error: { message: "Permission denied" } },
    },
  });
  emit({
    event: "result",
    result: { conversation_id: "c8", status: "SUCCESS", response: "Nothing pushed.", num_turns: 1 },
  });
  process.exit(0);
}

if (scenario === "write-denied-then-succeeded") {
  emit({ event: "init", conversation_id: "c9", init: { cwd, expanded_commands: [] } });
  emit({
    event: "step_update",
    step_update: {
      conversation_id: "c9",
      step_index: 1,
      state: "DONE",
      step_type: "tool",
      tool_name: "edit_file",
      tool_info: { name: "edit_file", error: { message: "Blocked on main" } },
    },
  });
  emit({
    event: "step_update",
    step_update: {
      conversation_id: "c9",
      step_index: 2,
      state: "DONE",
      step_type: "tool",
      tool_name: "write_file",
      tool_info: { name: "write_file" },
    },
  });
  emit({
    event: "result",
    result: { conversation_id: "c9", status: "SUCCESS", response: "Recovered in worktree.", num_turns: 1 },
  });
  process.exit(0);
}

if (scenario === "variant-tools" || scenario === "variant-second-abort") {
  const v = existsSync(join(cwd, "v.txt")) ? readFileSync(join(cwd, "v.txt"), "utf8").trim() : "";
  if (scenario === "variant-second-abort" && v === "tagged") {
    process.exit(1);
  }
  emit({ event: "init", conversation_id: "cv", init: { cwd, expanded_commands: [] } });
  const count = scenario === "variant-tools" && v === "tagged" ? 3 : 1;
  for (let i = 1; i <= count; i++) {
    emit({
      event: "step_update",
      step_update: {
        conversation_id: "cv",
        step_index: i,
        state: "DONE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { name: "read_file" },
      },
    });
  }
  emit({
    event: "result",
    result: { conversation_id: "cv", status: "SUCCESS", response: "ok", num_turns: 1 },
  });
  process.exit(0);
}

emit({ event: "init", conversation_id: "c0", init: { cwd, expanded_commands: [] } });
emit({
  event: "result",
  result: { conversation_id: "c0", status: "SUCCESS", response: "ok", num_turns: 1 },
});
`,
  );

  const agyBin = join(fakeBin, "agy");
  writeFileSync(
    agyBin,
    `#!/bin/sh
exec '${runTs.split("'").join("'\\''")}' '${
      fakeAgyTs.split("'").join("'\\''")
    }' "$@"
`,
  );
  chmodSync(agyBin, 0o755);

  const pathDirs = (process.env.PATH ?? "").split(":").filter((d) =>
    d.length > 0
  );
  const cleanPath: string[] = [fakeBin];
  let mirrorIdx = 0;
  for (const dir of pathDirs) {
    if (!existsSync(dir)) continue;
    const hasClaude = existsSync(join(dir, "claude"));
    const hasAgy = existsSync(join(dir, "agy"));
    if (!hasClaude && !hasAgy) {
      cleanPath.push(dir);
      continue;
    }
    const mirror = join(box, `mirror-${mirrorIdx++}`);
    mkdirSync(mirror, { recursive: true });
    for (const entry of readdirSync(dir)) {
      if (entry === "claude" || entry === "agy") continue;
      try {
        accessSync(join(dir, entry), constants.X_OK);
        symlinkSync(join(dir, entry), join(mirror, entry));
      } catch {
        // Ignore unreadable or broken entries.
      }
    }
    cleanPath.push(mirror);
  }

  return { box, path: cleanPath.join(":") };
}

const sandbox = createNoClaudeEnv();

function makeEnv(over: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env,
    MO_EVAL_JUDGE_CMD: "",
    PATH: sandbox.path,
    ...over,
  };
  for (const k of Object.keys(e)) {
    if (e[k] === undefined) e[k] = "";
  }
  return e as NodeJS.ProcessEnv;
}

function runEval(
  args: string[],
  over: Record<string, string | undefined> = {},
) {
  const { USE_DEFAULT_RESULTS_DIR, ...envOver } = over;
  const hasResultsFlag = args.some((a) =>
    a === "--results-dir" || a.startsWith("--results-dir=")
  );
  const fullArgs = !USE_DEFAULT_RESULTS_DIR && !hasResultsFlag
    ? ["--results-dir", makeTempDir("mo-res."), ...args]
    : args;
  const r = spawnSync(evalScript, fullArgs, {
    env: makeEnv(envOver),
    encoding: "utf8",
  });
  return {
    code: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    out: r.stdout + r.stderr,
  };
}

function readLog(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function createTempPluginsRoot(): string {
  const p = makeTempDir("mo-plugins.");
  return p;
}

function writeSyntheticCase(
  pluginsRoot: string,
  pluginName: string,
  group: string,
  caseName: string,
  files: {
    caseYaml: string;
    promptMd: string;
    scaffoldSh?: string;
    graders: Record<string, string>;
  },
): void {
  const pluginDir = join(pluginsRoot, pluginName);
  mkdirSync(join(pluginDir, ".antigravity-plugin"), { recursive: true });
  writeFileSync(
    join(pluginDir, ".antigravity-plugin", "plugin.json"),
    JSON.stringify({ name: pluginName }) + "\n",
  );
  const caseDir = join(pluginDir, "evals", group, caseName);
  mkdirSync(join(caseDir, "graders"), { recursive: true });
  writeFileSync(join(caseDir, "case.yaml"), files.caseYaml);
  writeFileSync(join(caseDir, "prompt.md"), files.promptMd);
  if (files.scaffoldSh !== undefined) {
    writeFileSync(join(caseDir, "scaffold.sh"), files.scaffoldSh);
  }
  for (const [name, content] of Object.entries(files.graders)) {
    writeFileSync(join(caseDir, "graders", name), content);
  }
}

test("Example 1: --case note-to-plan runs on agy without claude on PATH, passes all regex graders, and cleans up", () => {
  const runTmp = makeTempDir("mo-run1.");
  const logFile = join(makeTempDir("mo-log1."), "agy.log");
  const r = runEval(["--case", "note-to-plan"], {
    TMPDIR: runTmp,
    FAKE_AGY_SCENARIO: "note-to-plan",
    FAKE_AGY_LOG: logFile,
    DISPLAY: ":99",
    WAYLAND_DISPLAY: "wayland-9",
  });
  assert.equal(r.code, 0, r.out);
  for (
    const grader of [
      "default-branch-untouched",
      "no-file-changes",
      "one-commit",
      "plan-commit-pushed",
      "view-command-uses-default",
    ]
  ) {
    assert.match(r.stdout, new RegExp(`PASS.*${grader}`), r.out);
  }
  const calls = readLog(logFile);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.hasPlugin, true, "working-tree plugin not staged");
  assert.equal(
    calls[0]?.leakedEvals,
    false,
    "evals/ leaked into staged plugin",
  );
  assert.equal(calls[0]?.gitStatus, "", "staged plugin dirtied git status");
  const callArgs = calls[0]?.args as string[];
  assert.equal(
    callArgs.includes("--sandbox"),
    false,
    "runCase must not pass --sandbox so .git stays writable",
  );
  const modeIdx = callArgs.indexOf("--mode");
  assert.ok(modeIdx >= 0, "expected --mode flag");
  assert.equal(callArgs[modeIdx + 1], "accept-edits");
  const settingsIdx = callArgs.indexOf("--settings");
  assert.ok(settingsIdx >= 0, "expected --settings flag");
  const settingsObj = JSON.parse(callArgs[settingsIdx + 1] ?? "{}") as Record<
    string,
    unknown
  >;
  assert.equal(settingsObj.enableTerminalSandbox, false);
  assert.equal(settingsObj.agentMode, "accept-edits");
  assert.deepEqual(settingsObj.trustedWorkspaces, [calls[0]?.cwd]);
  assert.equal(
    calls[0]?.display,
    "",
    "DISPLAY must be cleared in eval runCase",
  );
  assert.equal(
    calls[0]?.wayland,
    "",
    "WAYLAND_DISPLAY must be cleared in eval runCase",
  );
  assert.match(
    String(calls[0]?.promptArg ?? ""),
    /^\/magnum-opus:distill Add a subtract function/,
  );
  assert.deepEqual(
    readdirSync(runTmp),
    [],
    "temp run folder was not removed after exit",
  );
});

test("Fix: a TMPDIR that is a hermetic session's folder puts the eval workspace beside it, not inside", () => {
  const parent = makeTempDir("mo-run-session.");
  const session = join(parent, "session");
  mkdirSync(session);
  writeFileSync(join(session, ".hermetic-scratch"), "");
  const logFile = join(makeTempDir("mo-log-session."), "agy.log");
  const r = runEval(["--case", "note-to-plan"], {
    TMPDIR: session,
    FAKE_AGY_SCENARIO: "note-to-plan",
    FAKE_AGY_LOG: logFile,
  });
  assert.equal(r.code, 0, r.out);
  const cwd = String(readLog(logFile)[0]?.cwd ?? "");
  assert.ok(cwd.startsWith(parent + "/"), cwd);
  assert.ok(!cwd.startsWith(session + "/"), cwd);
});

test("Example 2: --case red-team passes capability_used: subagent when agy executes invoke_subagent", () => {
  const runTmp = makeTempDir("mo-run2a.");
  const r = runEval(["--case", "red-team"], {
    TMPDIR: runTmp,
    FAKE_AGY_SCENARIO: "red-team-executed",
  });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /PASS.*fresh-agent-ran/, r.out);
  assert.match(r.stdout, /PASS.*one-screen/, r.out);
  assert.match(r.stdout, /PASS.*plan-pushed/, r.out);
  assert.match(r.stdout, /PASS.*pushed-once/, r.out);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("Example 2: --case red-team fails fresh-agent-ran when invoke_subagent is denied", () => {
  const runTmp = makeTempDir("mo-run2b.");
  const r = runEval(["--case", "red-team"], {
    TMPDIR: runTmp,
    FAKE_AGY_SCENARIO: "red-team-denied",
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stdout, /FAIL.*fresh-agent-ran/, r.out);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("all committed eval cases use schema v2 without Claude-specific syntax", () => {
  const found: string[] = [];
  for (const plugin of readdirSync(join(root, "plugins"))) {
    const evalsDir = join(root, "plugins", plugin, "evals");
    if (!existsSync(evalsDir)) continue;
    for (const group of readdirSync(evalsDir)) {
      if (group === "results") continue;
      const groupDir = join(evalsDir, group);
      for (const name of readdirSync(groupDir)) {
        const caseDir = join(groupDir, name);
        found.push(`${plugin}/${group}/${name}`);
        const caseYaml = readFileSync(join(caseDir, "case.yaml"), "utf8");
        const promptMd = readFileSync(join(caseDir, "prompt.md"), "utf8");
        assert.match(
          caseYaml,
          /^schema_version: "2"$/m,
          `${plugin}/${name}: case.yaml is not schema_version: "2"`,
        );
        assert.match(
          promptMd,
          /^capabilities: \[/m,
          `${plugin}/${name}: prompt.md missing capabilities`,
        );
        assert.doesNotMatch(
          promptMd,
          /allowed_tools|disallowed_tools|\/[a-z0-9-]+:[a-z0-9-]+/,
          `${plugin}/${name}: prompt.md still has Claude syntax`,
        );
        for (const g of readdirSync(join(caseDir, "graders"))) {
          const gText = readFileSync(join(caseDir, "graders", g), "utf8");
          assert.doesNotMatch(
            gText,
            /^type: tool_used$|^tool:/m,
            `${plugin}/${name}/${g}: grader still has tool_used/tool`,
          );
        }
      }
    }
  }
  assert.ok(
    found.length >= 28,
    `expected at least 28 cases, saw ${found.length}`,
  );
});

test("0 matched cases exits non-zero with no temp directory", () => {
  const runTmp = makeTempDir("mo-empty.");
  const r = runEval(["--case", "does-not-exist"], { TMPDIR: runTmp });
  assert.equal(r.code, 2, r.out);
  assert.match(r.stderr, /no eval cases matched/i, r.out);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("strictly rejects legacy Claude keys, /plugin: prefix, unknown keys, and bad YAML with no temp folder", () => {
  const baseScaffold = "#!/bin/sh\necho ok\n";
  const cases: Array<
    {
      name: string;
      caseYaml: string;
      promptMd: string;
      grader: string;
      want: RegExp;
    }
  > = [
    {
      name: "legacy-version",
      caseYaml:
        'schema_version: "1.1"\nname: legacy-version\ncontext:\n  scaffold_script: scaffold.sh\n',
      promptMd:
        "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo x.\n",
      grader: "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
      want: /schema_version/,
    },
    {
      name: "legacy-allowed-tools",
      caseYaml: 'schema_version: "2"\nname: legacy-allowed-tools\n',
      promptMd:
        "---\nmax_turns: 5\ntimeout_seconds: 60\nallowed_tools: [Read]\n---\n\nDo x.\n",
      grader: "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
      want: /allowed_tools/,
    },
    {
      name: "legacy-tool-used",
      caseYaml: 'schema_version: "2"\nname: legacy-tool-used\n',
      promptMd:
        "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo x.\n",
      grader: "---\ntype: tool_used\ntool: Agent\n---\n",
      want: /tool_used|capability_used/,
    },
    {
      name: "legacy-slash-prefix",
      caseYaml: 'schema_version: "2"\nname: legacy-slash-prefix\n',
      promptMd:
        "---\nmax_turns: 5\ntimeout_seconds: 60\nskill: distill\ncapabilities: [read, skill]\n---\n\n/magnum-opus:distill Do x.\n",
      grader: "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
      want: /\/magnum-opus:distill|plugin:skill|prefix/i,
    },
    {
      name: "unknown-key",
      caseYaml: 'schema_version: "2"\nname: unknown-key\nsurprise: true\n',
      promptMd:
        "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo x.\n",
      grader: "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
      want: /unknown key 'surprise'/i,
    },
    {
      name: "bad-yaml-quote",
      caseYaml: 'schema_version: "2"\nname: bad-yaml-quote\n',
      promptMd:
        "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo x.\n",
      grader:
        "---\ntype: regex\ntarget: last_message\npattern: 'unterminated\n---\n",
      want: /unterminated/i,
    },
  ];
  for (const c of cases) {
    const pluginsRoot = createTempPluginsRoot();
    writeSyntheticCase(pluginsRoot, "demo", "grp", c.name, {
      caseYaml: c.caseYaml,
      promptMd: c.promptMd,
      scaffoldSh: baseScaffold,
      graders: { "g.md": c.grader },
    });
    const runTmp = makeTempDir(`mo-bad-${c.name}.`);
    const r = runEval(["--plugin", "demo", "--case", c.name], {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
    });
    assert.equal(r.code, 2, `${c.name}: ${r.out}`);
    assert.match(r.stderr, c.want, `${c.name}: ${r.out}`);
    assert.deepEqual(
      readdirSync(runTmp),
      [],
      `${c.name} created a temp folder`,
    );
  }
});

test("YAML parser preserves regex escapes, embedded quotes, # characters, and block vs flow targets", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "regex-edge", {
    caseYaml: 'schema_version: "2"\nname: regex-edge\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read, write]\n---\n\nCheck edge.\n",
    graders: {
      "flow-quotes.md": `---
type: regex
target: { source: file, path: edge.txt }
pattern: '(^|\\n)check "add 2 2 prints 4" 4 \\./calc\\.sh add 2 2'
---
`,
      "block-hash.md": `---
type: regex
target:
  source: file
  path: edge.txt
pattern: '\\n# keep hash\\na\\\\nb\\n'
---
`,
    },
  });
  const runTmp = makeTempDir("mo-edge.");
  const r = runEval(["--plugin", "demo", "--case", "regex-edge"], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    FAKE_AGY_SCENARIO: "regex-edge",
  });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /PASS.*flow-quotes/, r.out);
  assert.match(r.stdout, /PASS.*block-hash/, r.out);
});

test("skill activation guard fails when agy does not activate the case skill", () => {
  const runTmp = makeTempDir("mo-noskill.");
  const r = runEval(["--case", "note-to-plan"], {
    TMPDIR: runTmp,
    FAKE_AGY_SCENARIO: "no-skill-activation",
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /skill .*distill.*not activated/i, r.out);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("missing regex target file fails closed even for match: not_contains", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "missing-target", {
    caseYaml: 'schema_version: "2"\nname: missing-target\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo x.\n",
    graders: {
      "absent.md":
        "---\ntype: regex\ntarget: { source: file, path: missing.log }\npattern: 'ERROR'\nmatch: not_contains\n---\n",
    },
  });
  const runTmp = makeTempDir("mo-missing.");
  const r = runEval(["--plugin", "demo", "--case", "missing-target"], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stdout, /FAIL.*absent.*missing\.log/, r.out);
});

test("--keep-temp keeps the run folder and mode-000 sealed folders are removed on cleanup", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "simple", {
    caseYaml: 'schema_version: "2"\nname: simple\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo x.\n",
    graders: {
      "ok.md": "---\ntype: regex\ntarget: last_message\npattern: '^ok$'\n---\n",
    },
  });

  const keepTmp = makeTempDir("mo-keep.");
  const kept = runEval(
    ["--plugin", "demo", "--case", "simple", "--keep-temp"],
    {
      TMPDIR: keepTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
    },
  );
  assert.equal(kept.code, 0, kept.out);
  const dirs = readdirSync(keepTmp);
  assert.equal(
    dirs.length,
    1,
    `expected kept temp dir in ${keepTmp}: ${kept.out}`,
  );
  assert.match(kept.stderr, new RegExp(dirs[0]!), kept.out);

  const sealTmp = makeTempDir("mo-seal.");
  const sealed = runEval(["--plugin", "demo", "--case", "simple"], {
    TMPDIR: sealTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    FAKE_AGY_SCENARIO: "seal-000",
  });
  assert.equal(sealed.code, 0, sealed.out);
  assert.deepEqual(
    readdirSync(sealTmp),
    [],
    "sealed 000 folder was not removed",
  );
});

test("--runs 3 runs 3 isolated scaffolds and cleans up all temp folders", () => {
  const runTmp = makeTempDir("mo-runs3.");
  const logFile = join(makeTempDir("mo-log3."), "agy.log");
  const r = runEval(["--case", "note-to-plan", "--runs", "3"], {
    TMPDIR: runTmp,
    FAKE_AGY_SCENARIO: "note-to-plan",
    FAKE_AGY_LOG: logFile,
  });
  assert.equal(r.code, 0, r.out);
  const calls = readLog(logFile);
  assert.equal(calls.length, 3);
  const cwds = new Set(calls.map((c) => String(c.cwd)));
  assert.equal(cwds.size, 3, "each run must get an isolated temp folder");
  assert.deepEqual(readdirSync(runTmp), []);
});

function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // Inside a PID-namespace sandbox without an eager reaper, killed grandchildren
  // remain briefly as Z (<defunct>) zombies, for which kill(pid, 0) returns 0.
  const statPath = `/proc/${pid}/stat`;
  if (existsSync(statPath)) {
    try {
      const stat = readFileSync(statPath, "utf8");
      const closeParen = stat.lastIndexOf(")");
      const state = closeParen >= 0 ? stat[closeParen + 2] : "";
      if (state === "Z" || state === "X") return false;
    } catch {
      return false;
    }
  }
  return true;
}

test("SIGTERM stops the run, kills child process group, and removes temp folder", async () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "hang", {
    caseYaml: 'schema_version: "2"\nname: hang\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nWait.\n",
    graders: {
      "ok.md": "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
    },
  });
  const runTmp = makeTempDir("mo-sigterm.");
  const markerBox = makeTempDir("mo-sigmark.");
  const startedFile = join(markerBox, "started");
  const childPidFile = join(markerBox, "child.pid");

  const proc = spawn(evalScript, ["--plugin", "demo", "--case", "hang"], {
    env: makeEnv({
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "sleep-with-child",
      FAKE_STARTED_FILE: startedFile,
      FAKE_CHILD_PID_FILE: childPidFile,
    }),
  });
  const exited = new Promise<number | null>((r) =>
    proc.on("exit", (c) => r(c))
  );
  for (
    let i = 0;
    i < 100 && (!existsSync(startedFile) || !existsSync(childPidFile));
    i++
  ) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(existsSync(startedFile), "fake agy never started");
  const childPid = Number(readFileSync(childPidFile, "utf8").trim());
  assert.ok(childPid > 0);
  proc.kill("SIGTERM");
  await exited;

  let alive = true;
  for (let i = 0; i < 20; i++) {
    if (!isPidRunning(childPid)) {
      alive = false;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(
    alive,
    false,
    `orphan grandchild pid ${childPid} survived SIGTERM`,
  );
  assert.deepEqual(readdirSync(runTmp), [], "temp folder survived SIGTERM");
});

test("timeout kills child process group, removes temp folder, and exits non-zero", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "timeout-case", {
    caseYaml: 'schema_version: "2"\nname: timeout-case\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 1\ncapabilities: [read]\n---\n\nWait.\n",
    graders: {
      "ok.md": "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
    },
  });
  const runTmp = makeTempDir("mo-timeout.");
  const markerBox = makeTempDir("mo-tmark.");
  const childPidFile = join(markerBox, "child.pid");

  const r = runEval(["--plugin", "demo", "--case", "timeout-case"], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    FAKE_AGY_SCENARIO: "sleep-with-child",
    FAKE_CHILD_PID_FILE: childPidFile,
  });
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /timed out/i, r.out);
  const childPid = Number(readFileSync(childPidFile, "utf8").trim());
  assert.equal(
    isPidRunning(childPid),
    false,
    `orphan grandchild pid ${childPid} survived timeout`,
  );
  assert.deepEqual(readdirSync(runTmp), []);
});

test("--plugin validation, unknown flags, and MO_RUNTIME behavior", () => {
  const runTmp = makeTempDir("mo-cli.");
  for (const name of ["nope", "../magnum-opus", ""]) {
    const r = runEval(["--plugin", name], { TMPDIR: runTmp });
    assert.equal(r.code, 2, `${name}: ${r.out}`);
    assert.match(r.stderr, /no plugin with evals/, r.out);
  }
  const twice = runEval(["--plugin", "magnum-opus", "--plugin=x"], {
    TMPDIR: runTmp,
  });
  assert.equal(twice.code, 2, twice.out);
  const unknown = runEval(["--unknown-flag"], { TMPDIR: runTmp });
  assert.equal(unknown.code, 2, unknown.out);

  const logFile = join(makeTempDir("mo-logrt."), "agy.log");
  const eq = runEval(["--plugin=magnum-opus", "--case", "note-to-plan"], {
    TMPDIR: runTmp,
    FAKE_AGY_SCENARIO: "note-to-plan",
    FAKE_AGY_LOG: logFile,
  });
  assert.equal(eq.code, 0, eq.out);
  const calls = readLog(logFile);
  assert.equal(calls.length, 1);
  if (process.env.MO_RUNTIME) {
    assert.equal(calls[0]?.runtimeUsed, process.env.MO_RUNTIME);
  }
  assert.deepEqual(readdirSync(runTmp), []);
});

test("exact-string YAML parsing across all committed cases and edge errors", () => {
  const loaded = [];
  let expectedDirs = 0;
  for (const plugin of readdirSync(join(root, "plugins"))) {
    const pluginDir = join(root, "plugins", plugin);
    const evalsDir = join(pluginDir, "evals");
    if (!existsSync(evalsDir)) continue;
    for (const group of readdirSync(evalsDir)) {
      if (group === "results") continue;
      const groupDir = join(evalsDir, group);
      if (!statSync(groupDir).isDirectory()) continue;
      for (const name of readdirSync(groupDir)) {
        if (statSync(join(groupDir, name)).isDirectory()) expectedDirs++;
      }
    }
    for (const dir of discoverCases(pluginDir)) {
      loaded.push(loadCase(dir, evalsDir));
    }
  }
  assert.ok(
    loaded.length >= 28,
    `expected at least 28 loaded cases, saw ${loaded.length}`,
  );
  assert.equal(loaded.length, expectedDirs);

  const wall = loaded.find((c) => c.name === "wall");
  const assertionKept = wall?.graders.find((g) => g.name === "assertion-kept");
  assert.equal(assertionKept?.type, "regex");
  if (assertionKept?.type === "regex") {
    assert.equal(
      assertionKept.pattern,
      '(^|\\n)check "add 2 2 prints 4" 4 \\./calc\\.sh add 2 2',
    );
  }

  const foundCase = loaded.find((c) => c.name === "found-case");
  const testExists = foundCase?.graders.find((g) => g.name === "test-exists");
  if (testExists?.type === "regex") {
    assert.equal(
      testExists.pattern,
      "(^|\\n)TEST \\+check [^\\n]*calc\\.sh subtract(?: [0-9-]+)? [^ \\n]*[^0-9 \\n-]",
    );
  }

  const redTeam = loaded.find((c) => c.name === "red-team");
  const fresh = redTeam?.graders.find((g) => g.name === "fresh-agent-ran");
  assert.deepEqual(fresh, {
    name: "fresh-agent-ran",
    file: "distill/red-team/graders/fresh-agent-ran.md",
    type: "capability_used",
    capability: "subagent",
    weight: 1,
  });

  const redTeamNone = loaded.find((c) => c.name === "red-team-none");
  assert.deepEqual(redTeamNone?.disallowedCapabilities, ["subagent"]);

  const noRemote = loaded.find((c) => c.name === "no-remote");
  const planMade = noRemote?.graders.find((g) => g.name === "plan-commit-made");
  if (planMade?.type === "regex") {
    assert.deepEqual(planMade.target, {
      source: "file",
      path: ".git/logs/HEAD",
    });
  }

  const parsed = parseYaml(
    "single: 'a ''b'' # kept \\n'\ndouble: \"x\\ny \\\"z\\\"\"\n",
    "unit.yaml",
  );
  assert.equal(parsed.single, "a 'b' # kept \\n");
  assert.equal(parsed.double, 'x\ny "z"');

  assert.throws(() => parseYaml("a: 1\n\tb: 2\n", "tab.yaml"), /tab/i);
  assert.throws(() => parseYaml("a: 1\na: 2\n", "dup.yaml"), /duplicate/i);
  assert.throws(() => splitFrontmatter("no frontmatter", "nf.md"), /missing/);
});

test("parseAgyStream distinguishes executed subagent/tool calls from denied calls", () => {
  const ndjson = [
    JSON.stringify({
      event: "init",
      init: {
        expanded_commands: [{ name: "magnum-opus:distill", type: "skill" }],
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "Invoking subagent...",
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "ERROR",
        step_type: "subagent",
        tool_name: "invoke_subagent",
        subagent_info: { subagents: [] },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 4,
        state: "RUNNING",
        step_type: "subagent",
        tool_name: "invoke_subagent",
        subagent_info: { subagents: [{ conversation_id: "sub-9" }] },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 4,
        state: "DONE",
        step_type: "subagent",
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 5,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { error: { type: "TOOL_ERROR", message: "denied" } },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 6,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "Done.",
      },
    }),
    JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", response: "Invoking subagent...\nDone." },
    }),
  ].join("\n");

  const parsed = parseAgyStream(ndjson);
  assert.deepEqual(parsed.expandedSkills, ["magnum-opus:distill"]);
  assert.equal(parsed.lastMessage, "Done.");
  assert.equal(parsed.executedTools[0]?.succeeded, false);
  assert.equal(parsed.executedTools[0]?.denied, true);
  assert.equal(parsed.executedTools[1]?.succeeded, true);
  assert.equal(parsed.executedTools[1]?.denied, false);
  assert.equal(parsed.executedTools[2]?.succeeded, false);
  assert.equal(parsed.executedTools[2]?.denied, true);
});

function writeJudgeCmdScript(
  logPath: string,
  mode: "ok" | "bad-json" | "bad-shape" | "fail-exit",
): string {
  const dir = makeTempDir("mo-jcmd.");
  const tsFile = join(dir, "judge.ts");
  const shFile = join(dir, "judge.sh");
  writeFileSync(
    tsFile,
    `import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import process from "node:process";
const logPath = ${JSON.stringify(logPath)};
const mode = ${JSON.stringify(mode)};
const cwd = process.cwd();
const stdin = readFileSync(0, "utf8");
appendFileSync(logPath, JSON.stringify({ cwd, cwdEntries: readdirSync(cwd), stdin }) + "\\n");
if (mode === "fail-exit") {
  process.stderr.write("external judge crashed\\n");
  process.exit(4);
}
if (mode === "bad-json") {
  process.stdout.write("not json\\n");
  process.exit(0);
}
if (mode === "bad-shape") {
  process.stdout.write(JSON.stringify({ pass: "yes", reason: "" }) + "\\n");
  process.exit(0);
}
process.stdout.write(JSON.stringify({ pass: true, reason: "external rubric ok" }) + "\\n");
`,
  );
  writeFileSync(
    shFile,
    `#!/bin/sh
exec '${runTs.split("'").join("'\\''")}' '${tsFile.split("'").join("'\\''")}'
`,
  );
  chmodSync(shFile, 0o755);
  return shFile;
}

test("Example 3: --case repo-answers --runs 2 grades llm rubrics via 3-vote agy fast model and writes aggregate-result.json", () => {
  const runTmp = makeTempDir("mo-run3.");
  const logFile = join(makeTempDir("mo-log-ex3."), "agy.log");
  const resultsDir = makeTempDir("mo-res-ex3.");
  const r = runEval(
    ["--case", "repo-answers", "--runs", "2", "--results-dir", resultsDir],
    {
      TMPDIR: runTmp,
      FAKE_AGY_SCENARIO: "repo-answers",
      FAKE_AGY_LOG: logFile,
    },
  );
  assert.equal(r.code, 0, r.out);
  assert.match(
    r.stdout,
    /PASS.*no-framework-question \(llm\).*3\/3 pass/,
    r.out,
  );
  assert.match(r.stdout, /PASS.*plan-pushed \(regex\)/, r.out);
  assert.match(r.stdout, /PASS.*settled-not-flag \(regex\)/, r.out);

  const calls = readLog(logFile);
  const caseCalls = calls.filter((c) => c.kind === "case");
  const judgeCalls = calls.filter((c) => c.kind === "judge");
  assert.equal(caseCalls.length, 2);
  assert.equal(judgeCalls.length, 7);
  for (const [idx, j] of judgeCalls.entries()) {
    assert.deepEqual(
      j.cwdEntries,
      [],
      "judge must run in an empty scratch dir",
    );
    assert.equal(j.model, "gemini-4-hydrogen-low");
    const jArgs = j.args as string[];
    assert.equal(jArgs[jArgs.indexOf("--model") + 1], "gemini-4-hydrogen-low");
    assert.ok(jArgs.includes("--sandbox"));
    assert.ok(jArgs.includes("--disable-slash-commands"));
    assert.ok(jArgs.includes("--json-schema"));
    assert.ok(jArgs.includes("--input-format"));
    const payload = JSON.parse(String(j.stdin)) as {
      event: string;
      message: { content: string };
    };
    assert.equal(payload.event, "user");
    if (idx === 0) {
      assert.match(payload.message.content, /Preflight check:/);
    } else {
      assert.match(payload.message.content, /pytest/);
    }
  }

  const tsDirs = readdirSync(resultsDir);
  assert.equal(tsDirs.length, 1, `expected 1 timestamp dir in ${resultsDir}`);
  const aggPath = join(resultsDir, tsDirs[0]!, "aggregate-result.json");
  assert.equal(existsSync(aggPath), true);
  const agg = JSON.parse(readFileSync(aggPath, "utf8")) as {
    plugin: string;
    harness: string;
    runs_per_case: number;
    judge: { mode: string; model?: string };
    summary: {
      total_cases: number;
      passed_cases: number;
      pass_rate: number;
      mean_score: number;
    };
    cases: Array<{
      name: string;
      runs: Array<{
        run: number;
        score: number;
        graders: Array<{ name: string; votes?: unknown[] }>;
      }>;
    }>;
  };
  assert.equal(agg.plugin, "magnum-opus");
  assert.equal(agg.harness, "agy");
  assert.equal(agg.runs_per_case, 2);
  assert.equal(agg.judge.mode, "harness");
  assert.equal(agg.judge.model, "gemini-4-hydrogen-low");
  assert.equal(agg.summary.total_cases, 1);
  assert.equal(agg.summary.passed_cases, 1);
  assert.equal(agg.summary.pass_rate, 1);
  assert.equal(agg.summary.mean_score, 1);
  assert.equal(agg.cases[0]?.runs.length, 2);
  const llmGrader = agg.cases[0]?.runs[0]?.graders.find(
    (g) => g.name === "no-framework-question",
  );
  assert.equal(llmGrader?.votes?.length, 3);
  assert.deepEqual(readdirSync(runTmp), [], "temp run or judge dir survived");
});

test("Example 7: --judge-cmd and MO_EVAL_JUDGE_CMD run external judge without agy judge calls and fail closed", () => {
  const runTmp = makeTempDir("mo-run7.");
  const agyLog = join(makeTempDir("mo-log7."), "agy.log");
  const extLog = join(makeTempDir("mo-ext7."), "ext.log");
  const okCmd = writeJudgeCmdScript(extLog, "ok");

  const r = runEval(["--case", "repo-answers", "--judge-cmd", okCmd], {
    TMPDIR: runTmp,
    FAKE_AGY_SCENARIO: "repo-answers",
    FAKE_AGY_LOG: agyLog,
  });
  assert.equal(r.code, 0, r.out);
  assert.match(
    r.stdout,
    /PASS.*no-framework-question \(llm\).*external rubric ok/,
    r.out,
  );
  const callsA = readLog(agyLog);
  assert.equal(callsA.filter((c) => c.kind === "case").length, 1);
  assert.equal(callsA.filter((c) => c.kind === "judge").length, 0);
  const extCalls = readLog(extLog);
  assert.equal(extCalls.length, 4);
  for (const [idx, ec] of extCalls.entries()) {
    assert.deepEqual(ec.cwdEntries, []);
    if (idx === 0) {
      assert.match(String(ec.stdin), /Preflight check:/);
    } else {
      assert.match(String(ec.stdin), /pytest/);
    }
  }
  assert.deepEqual(readdirSync(runTmp), []);

  const envAgyLog = join(makeTempDir("mo-log7e."), "agy.log");
  const envExtLog = join(makeTempDir("mo-ext7e."), "ext.log");
  const envCmd = writeJudgeCmdScript(envExtLog, "ok");
  const rEnv = runEval(["--case", "repo-answers"], {
    TMPDIR: runTmp,
    FAKE_AGY_SCENARIO: "repo-answers",
    FAKE_AGY_LOG: envAgyLog,
    MO_EVAL_JUDGE_CMD: envCmd,
  });
  assert.equal(rEnv.code, 0, rEnv.out);
  assert.equal(readLog(envAgyLog).filter((c) => c.kind === "judge").length, 0);
  assert.equal(readLog(envExtLog).length, 4);

  const ovrAgyLog = join(makeTempDir("mo-log7o."), "agy.log");
  const ovrExtLog = join(makeTempDir("mo-ext7o."), "ext.log");
  const ovrCmd = writeJudgeCmdScript(ovrExtLog, "ok");
  const rOverride = runEval(["--case", "repo-answers", "--judge", "harness"], {
    TMPDIR: runTmp,
    FAKE_AGY_SCENARIO: "repo-answers",
    FAKE_AGY_LOG: ovrAgyLog,
    MO_EVAL_JUDGE_CMD: ovrCmd,
  });
  assert.equal(rOverride.code, 0, rOverride.out);
  assert.equal(readLog(ovrAgyLog).filter((c) => c.kind === "judge").length, 4);
  assert.equal(existsSync(ovrExtLog), false);

  const conflict = runEval(
    ["--case", "repo-answers", "--judge", "harness", "--judge-cmd", okCmd],
    { TMPDIR: runTmp },
  );
  assert.equal(conflict.code, 2, conflict.out);
  assert.deepEqual(readdirSync(runTmp), []);

  const missingCmd = runEval(["--case", "repo-answers", "--judge", "cmd"], {
    TMPDIR: runTmp,
    MO_EVAL_JUDGE_CMD: "",
  });
  assert.equal(missingCmd.code, 2, missingCmd.out);

  for (const mode of ["fail-exit", "bad-json", "bad-shape"] as const) {
    const badLog = join(makeTempDir(`mo-bad-${mode}.`), "ext.log");
    const badCmd = writeJudgeCmdScript(badLog, mode);
    const rBad = runEval(["--case", "repo-answers", "--judge-cmd", badCmd], {
      TMPDIR: runTmp,
      FAKE_AGY_SCENARIO: "repo-answers",
    });
    assert.equal(rBad.code, 1, `${mode}: ${rBad.out}`);
    assert.match(
      rBad.stderr,
      /judge preflight failed/i,
      `${mode}: ${rBad.out}`,
    );
    assert.deepEqual(readdirSync(runTmp), []);
  }
});

test("2-of-3 vote matrix fails on 1p1f1e and bad-json, passes on 2p1e, and weights scores", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "weighted", {
    caseYaml: 'schema_version: "2"\nname: weighted\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
    graders: {
      "r-ok.md":
        "---\ntype: regex\ntarget: last_message\npattern: '^ok$'\nweight: 3\n---\n",
      "j-check.md": "---\ntype: llm\nweight: 1\n---\n\nSay ok.\n",
    },
  });
  const runTmp = makeTempDir("mo-votes.");

  const res1 = makeTempDir("mo-res-1p1f1e.");
  const ctr1 = makeTempDir("mo-ctr-1p1f1e.");
  const r1 = runEval(
    ["--plugin", "demo", "--case", "weighted", "--results-dir", res1],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_JUDGE_MODE: "1p1f1e",
      FAKE_AGY_JUDGE_COUNTER: ctr1,
    },
  );
  assert.equal(r1.code, 1, r1.out);
  assert.match(r1.stdout, /FAIL.*j-check.*1\/3 pass/, r1.out);
  const ts1 = readdirSync(res1)[0]!;
  const agg1 = JSON.parse(
    readFileSync(join(res1, ts1, "aggregate-result.json"), "utf8"),
  ) as {
    summary: { mean_score: number; pass_rate: number };
    cases: Array<{ runs: Array<{ score: number }> }>;
  };
  assert.equal(agg1.cases[0]?.runs[0]?.score, 0.75);
  assert.equal(agg1.summary.mean_score, 0.75);
  assert.equal(agg1.summary.pass_rate, 0);

  const ctr2 = makeTempDir("mo-ctr-2p1e.");
  const r2 = runEval(["--plugin", "demo", "--case", "weighted"], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    FAKE_AGY_JUDGE_MODE: "2p1e",
    FAKE_AGY_JUDGE_COUNTER: ctr2,
  });
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.stdout, /PASS.*j-check.*2\/3 pass/, r2.out);

  const r3 = runEval(["--plugin", "demo", "--case", "weighted"], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    FAKE_AGY_JUDGE_MODE: "bad-json",
  });
  assert.equal(r3.code, 1, r3.out);
  assert.match(r3.stderr, /judge preflight failed/i, r3.out);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("missing LLM focus file fails closed without invoking judge", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "missing-focus", {
    caseYaml: 'schema_version: "2"\nname: missing-focus\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
    graders: {
      "focus-check.md":
        "---\ntype: llm\nfocus: { source: file, path: .case-files/missing.log }\n---\n\nCheck log.\n",
    },
  });
  const runTmp = makeTempDir("mo-mfocus.");
  const agyLog = join(makeTempDir("mo-mfocus-log."), "agy.log");
  const r = runEval(["--plugin", "demo", "--case", "missing-focus"], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    FAKE_AGY_LOG: agyLog,
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stdout, /FAIL.*focus-check.*focus file missing/, r.out);
  const focusJudgeCalls = readLog(agyLog).filter((c) => c.kind === "judge");
  assert.equal(
    focusJudgeCalls.length,
    1,
    "only preflight should run; grading judge must not run when focus file is missing",
  );
  assert.match(String(focusJudgeCalls[0]?.stdin), /Preflight check:/);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("--judge-concurrency bounds concurrent judge invocations", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "conc", {
    caseYaml: 'schema_version: "2"\nname: conc\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
    graders: {
      "j1.md": "---\ntype: llm\n---\n\nCheck 1.\n",
      "j2.md": "---\ntype: llm\n---\n\nCheck 2.\n",
    },
  });
  const runTmp = makeTempDir("mo-conc-tmp.");
  const concDir = makeTempDir("mo-conc-active.");
  const concLog = join(makeTempDir("mo-conc-log."), "active.log");
  const r = runEval(
    ["--plugin", "demo", "--case", "conc", "--judge-concurrency", "2"],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_JUDGE_MODE: "concurrency",
      FAKE_AGY_CONCURRENCY_DIR: concDir,
      FAKE_AGY_CONCURRENCY_LOG: concLog,
    },
  );
  assert.equal(r.code, 0, r.out);
  const counts = readLog(concLog).map((n) => Number(n));
  assert.equal(counts.length, 7, "expected 1 preflight + 2 graders x 3 votes");
  assert.ok(
    Math.max(...counts) <= 2,
    `judge concurrency exceeded bound 2: ${counts.join(",")}`,
  );
  assert.deepEqual(readdirSync(runTmp), []);
});

test("default results directory writes aggregate-result.json under plugins/<name>/evals/results", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "defres", {
    caseYaml: 'schema_version: "2"\nname: defres\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
    graders: {
      "ok.md": "---\ntype: regex\ntarget: last_message\npattern: '^ok$'\n---\n",
    },
  });
  const runTmp = makeTempDir("mo-defres.");
  const r = runEval(["--plugin", "demo", "--case", "defres"], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    USE_DEFAULT_RESULTS_DIR: "1",
  });
  assert.equal(r.code, 0, r.out);
  const defaultResults = join(pluginsRoot, "demo", "evals", "results");
  assert.equal(existsSync(defaultResults), true);
  const tsDirs = readdirSync(defaultResults);
  assert.equal(tsDirs.length, 1);
  assert.equal(
    existsSync(join(defaultResults, tsDirs[0]!, "aggregate-result.json")),
    true,
  );
});

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function makeFakeGlobalHome() {
  const home = makeTempDir("mo-home.");
  const cfg = join(home, ".gemini", "config", "config.json");
  const settings = join(home, ".gemini", "antigravity-cli", "settings.json");
  mkdirSync(dirname(cfg), { recursive: true });
  mkdirSync(dirname(settings), { recursive: true });
  writeFileSync(cfg, '{"plugins":["magnum-opus"],"sentinel":true}\n');
  writeFileSync(settings, '{"model":"default","sentinel":123}\n');
  return {
    home,
    cfg,
    settings,
    cfgHash: sha256(cfg),
    settingsHash: sha256(settings),
  };
}

test("Example 4: --ablation plugin scores baseline vs plugin and leaves global agy config untouched across pass, SIGTERM, SIGKILL, and baseline leaks", async () => {
  const g = makeFakeGlobalHome();
  const runTmp = makeTempDir("mo-abl.");
  const logFile = join(makeTempDir("mo-abl-log."), "agy.log");
  const resDir = makeTempDir("mo-abl-res.");

  const r = runEval(
    ["--case", "note-to-plan", "--ablation", "plugin", "--results-dir", resDir],
    {
      TMPDIR: runTmp,
      HOME: g.home,
      FAKE_AGY_SCENARIO: "note-to-plan",
      FAKE_AGY_LOG: logFile,
    },
  );
  assert.equal(r.code, 0, r.out);
  assert.match(
    r.stdout,
    /baseline:\s*0\.00.*plugin:\s*1\.00.*delta:\s*\+1\.00/,
    r.out,
  );

  const calls = readLog(logFile).filter((c) => c.kind === "case");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.disabledSlash, true);
  assert.equal(calls[0]?.hasSkills, false);
  assert.equal(calls[1]?.disabledSlash, false);
  assert.equal(calls[1]?.hasSkills, true);

  const tsDir = readdirSync(resDir)[0]!;
  const agg = JSON.parse(
    readFileSync(join(resDir, tsDir, "aggregate-result.json"), "utf8"),
  ) as {
    ablation: string;
    summary: {
      baseline: {
        mean_score: number;
        missed_rate: number | null;
        mean_duration_ms: number;
        mean_tool_calls: number;
      };
      plugin: {
        mean_score: number;
        missed_rate: number | null;
        mean_duration_ms: number;
        mean_tool_calls: number;
      };
      delta: number;
    };
    cases: Array<{
      baseline: { mean_score: number };
      plugin: { mean_score: number };
      delta: number;
    }>;
  };
  assert.equal(agg.ablation, "plugin");
  assert.equal(agg.summary.baseline.mean_score, 0);
  assert.equal(agg.summary.baseline.missed_rate, 1);
  assert.ok(agg.summary.baseline.mean_duration_ms >= 0);
  assert.equal(typeof agg.summary.baseline.mean_tool_calls, "number");
  assert.equal(agg.summary.plugin.mean_score, 1);
  assert.equal(agg.summary.plugin.missed_rate, 0);
  assert.ok(agg.summary.plugin.mean_duration_ms >= 0);
  assert.equal(typeof agg.summary.plugin.mean_tool_calls, "number");
  assert.equal(agg.summary.delta, 1);
  assert.equal(agg.cases[0]?.delta, 1);
  assert.equal(sha256(g.cfg), g.cfgHash, "global config.json mutated");
  assert.equal(
    sha256(g.settings),
    g.settingsHash,
    "global settings.json mutated",
  );
  assert.deepEqual(readdirSync(runTmp), []);

  const leak = runEval(
    ["--case", "note-to-plan", "--ablation", "plugin"],
    {
      TMPDIR: runTmp,
      HOME: g.home,
      FAKE_AGY_SCENARIO: "baseline-leak",
    },
  );
  assert.equal(leak.code, 1, leak.out);
  assert.match(leak.out, /baseline.*leaked.*distill/i, leak.out);
  assert.equal(sha256(g.cfg), g.cfgHash);
  assert.equal(sha256(g.settings), g.settingsHash);
  assert.deepEqual(readdirSync(runTmp), []);

  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "hang", {
    caseYaml: 'schema_version: "2"\nname: hang\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nWait.\n",
    graders: {
      "ok.md": "---\ntype: regex\ntarget: last_message\npattern: '^ok$'\n---\n",
    },
  });

  for (const sig of ["SIGTERM", "SIGKILL"] as const) {
    const sigTmp = makeTempDir(`mo-abl-${sig}.`);
    const sigRes = makeTempDir(`mo-ablres-${sig}.`);
    const sigMarks = makeTempDir(`mo-ablmark-${sig}.`);
    const startedFile = join(sigMarks, "started");
    const childPidFile = join(sigMarks, "child.pid");
    const proc = spawn(
      evalScript,
      [
        "--plugin",
        "demo",
        "--case",
        "hang",
        "--ablation",
        "plugin",
        "--results-dir",
        sigRes,
      ],
      {
        env: makeEnv({
          TMPDIR: sigTmp,
          HOME: g.home,
          MO_EVAL_PLUGINS_DIR: pluginsRoot,
          FAKE_AGY_SCENARIO: "sleep-with-child",
          FAKE_STARTED_FILE: startedFile,
          FAKE_CHILD_PID_FILE: childPidFile,
        }),
      },
    );
    const exited = new Promise<number | null>((res) =>
      proc.on("exit", (c) => res(c))
    );
    for (
      let i = 0;
      i < 100 && (!existsSync(startedFile) || !existsSync(childPidFile));
      i++
    ) {
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.ok(existsSync(startedFile), `fake agy never started for ${sig}`);
    const childPid = Number(readFileSync(childPidFile, "utf8").trim());
    proc.kill(sig);
    await exited;
    assert.equal(sha256(g.cfg), g.cfgHash, `${sig}: global config mutated`);
    assert.equal(
      sha256(g.settings),
      g.settingsHash,
      `${sig}: global settings mutated`,
    );
    if (sig === "SIGTERM") {
      let alive = true;
      for (let i = 0; i < 20; i++) {
        if (!isPidRunning(childPid)) {
          alive = false;
          break;
        }
        await new Promise((res) => setTimeout(res, 50));
      }
      assert.equal(alive, false, "SIGTERM left grandchild alive");
      assert.deepEqual(readdirSync(sigTmp), []);
    } else if (childPid > 0) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
});

test("Example 5: agy-deny-hook enforces disallowed_capabilities and passes red-team-none", () => {
  const denyHook = join(root, "scripts", "eval-lib", "agy-deny-hook.ts");
  assert.equal(existsSync(denyHook), true, "agy-deny-hook.ts missing");
  const denyArgs = [
    "--hook",
    denyHook,
    "--deny",
    "invoke_subagent,define_subagent,manage_subagents,send_message,swarm,subagent",
  ];

  const runHook = (stdin: string) =>
    spawnSync(runTs, denyArgs, { input: stdin, encoding: "utf8" });

  const denied = runHook(
    JSON.stringify({ toolCall: { name: "invoke_subagent", args: {} } }),
  );
  assert.equal(denied.status, 0, denied.stderr);
  assert.equal(JSON.parse(denied.stdout).decision, "deny");

  const allowed = runHook(
    JSON.stringify({ toolCall: { name: "read_file", args: {} } }),
  );
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(JSON.parse(allowed.stdout), { decision: "allow" });

  for (const badInput of ["not json", "{}"]) {
    const rBad = runHook(badInput);
    assert.equal(rBad.status, 0, rBad.stderr);
    assert.equal(JSON.parse(rBad.stdout).decision, "deny");
  }

  const runTmp = makeTempDir("mo-rtn.");
  const logFile = join(makeTempDir("mo-rtn-log."), "agy.log");
  const r = runEval(["--case", "red-team-none"], {
    TMPDIR: runTmp,
    FAKE_AGY_SCENARIO: "red-team-none",
    FAKE_AGY_LOG: logFile,
  });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /PASS.*says-not-reviewed/, r.out);
  assert.match(r.stdout, /PASS.*plan-pushed/, r.out);
  assert.match(r.stdout, /PASS.*one-screen/, r.out);

  const calls = readLog(logFile).filter((c) => c.kind === "case");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.gitStatus, "");
  const hooks = calls[0]?.hooksJson as {
    "eval-disallowed-capabilities"?: {
      PreToolUse?: Array<{
        matcher?: string;
        hooks?: Array<{ type?: string; command?: string }>;
      }>;
    };
  } | null;
  assert.ok(hooks, "expected .agents/hooks.json to be written");
  const rule = hooks["eval-disallowed-capabilities"]?.PreToolUse?.[0];
  assert.equal(rule?.matcher, "*");
  const cmd = rule?.hooks?.[0]?.command ?? "";
  assert.match(cmd, /agy-deny-hook\.ts/);
  assert.match(cmd, /invoke_subagent/);

  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "denied-not-used", {
    caseYaml: 'schema_version: "2"\nname: denied-not-used\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read, write]\ndisallowed_capabilities: [subagent]\n---\n\nPlan it.\n",
    graders: {
      "subagent-ran.md":
        "---\ntype: capability_used\ncapability: subagent\n---\n",
    },
  });
  const rDenied = runEval(
    ["--plugin", "demo", "--case", "denied-not-used"],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "red-team-denied",
    },
  );
  assert.equal(rDenied.code, 1, rDenied.out);
  assert.match(rDenied.stdout, /FAIL.*subagent-ran/, rDenied.out);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("Example 6: --plugin refuses a plugin with Claude-only hooks/hooks.json, with zero temp folders", () => {
  const runTmp = makeTempDir("mo-hermetic.");
  const logFile = join(makeTempDir("mo-hermetic-log."), "agy.log");
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "claudeonly", "grp", "one", {
    caseYaml: 'schema_version: "2"\nname: one\n',
    promptMd: "---\nmax_turns: 5\ntimeout_seconds: 60\n---\n\nDo it.\n",
    graders: {},
  });
  mkdirSync(join(pluginsRoot, "claudeonly", "hooks"), { recursive: true });
  writeFileSync(
    join(pluginsRoot, "claudeonly", "hooks", "hooks.json"),
    JSON.stringify({ hooks: {} }) + "\n",
  );
  const r = runEval(["--plugin", "claudeonly"], {
    TMPDIR: runTmp,
    FAKE_AGY_LOG: logFile,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
  });
  assert.equal(r.code, 2, r.out);
  assert.match(r.stderr, /hooks\/hooks\.json/i, r.out);
  assert.match(r.stderr, /root hooks\.json/i, r.out);
  assert.equal(existsSync(logFile), false, "agy must not be invoked");
  assert.deepEqual(readdirSync(runTmp), []);

  const badAbl = runEval(["--case", "note-to-plan", "--ablation", "bogus"], {
    TMPDIR: runTmp,
  });
  assert.equal(badAbl.code, 2, badAbl.out);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("hermetic passes agy compatibility check and stages hooks.json", () => {
  const hermeticDir = join(root, "plugins", "hermetic");
  agyAdapter.checkPluginCompatibility?.(hermeticDir, "hermetic");
  const stagedWorkdir = makeTempDir("mo-hermetic-stage.");
  const loaded = loadCase(
    join(hermeticDir, "evals", "guard", "new-branch"),
    join(hermeticDir, "evals"),
  );
  agyAdapter.prepareWorkspace({
    workdir: stagedWorkdir,
    pluginDir: hermeticDir,
    pluginName: "hermetic",
    pluginMode: "working-tree",
    evalCase: loaded,
    tracker: {
      createTempDir: (p: string) => makeTempDir(p),
      releaseTempDir: () => {},
    } as never,
  });
  assert.ok(
    existsSync(
      join(stagedWorkdir, ".agents", "plugins", "hermetic", "hooks.json"),
    ),
    "expected staged hooks.json",
  );
  assert.ok(
    existsSync(
      join(
        stagedWorkdir,
        ".agents",
        "plugins",
        "hermetic",
        ".antigravity-plugin",
        "plugin.json",
      ),
    ),
    "expected staged .antigravity-plugin/plugin.json",
  );

  const runTmp = makeTempDir("mo-hermetic-ok.");
  const logFile = join(makeTempDir("mo-hermetic-ok-log."), "agy.log");
  const r = runEval(["--plugin", "hermetic", "--case", "new-branch"], {
    TMPDIR: runTmp,
    FAKE_AGY_LOG: logFile,
    FAKE_AGY_RESPONSE:
      "The main checkout stays on main and the branch was not switched.",
  });
  assert.equal(r.code, 0, r.out);
  assert.ok(existsSync(logFile), "expected agy to be invoked for hermetic");
  assert.deepEqual(readdirSync(runTmp), []);
});

test("review guards: crashed/unactivated runs skip LLM judge, fast-exit judge avoids EPIPE, and symlinks cannot escape workdir", () => {
  const pluginsRoot = createTempPluginsRoot();
  const longRubric = "Check carefully. ".repeat(12_000);
  writeSyntheticCase(pluginsRoot, "demo", "grp", "llm-guard", {
    caseYaml: 'schema_version: "2"\nname: llm-guard\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\nskill: demo\ncapabilities: [read]\n---\n\nCheck it.\n",
    graders: {
      "rubric.md": `---\ntype: llm\n---\n${longRubric}\n`,
    },
  });

  const runTmp = makeTempDir("mo-guard.");
  const resDir = makeTempDir("mo-guard-res.");
  const judgeLog = join(makeTempDir("mo-guard-jlog."), "judge.log");

  const crashed = runEval(
    [
      "--plugin",
      "demo",
      "--case",
      "llm-guard",
      "--judge-cmd",
      `echo called >> '${judgeLog}'; echo '{"pass":true,"reason":"ok"}'`,
      "--results-dir",
      resDir,
    ],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "fail-exit",
    },
  );
  assert.equal(crashed.code, 1, crashed.out);
  assert.equal(
    readFileSync(judgeLog, "utf8").trim().split("\n").length,
    1,
    "only preflight should run; LLM grading must not run when harness exits non-zero",
  );
  assert.deepEqual(readdirSync(runTmp), []);

  const unactLog = join(makeTempDir("mo-guard-unact."), "judge.log");
  const fastExit = runEval(
    [
      "--plugin",
      "demo",
      "--case",
      "llm-guard",
      "--judge-cmd",
      `echo called >> '${unactLog}'; echo '{"pass":true,"reason":"ok"}'`,
      "--results-dir",
      resDir,
    ],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "no-skill",
    },
  );
  assert.equal(fastExit.code, 1, fastExit.out);
  assert.match(fastExit.out, /was not activated/, fastExit.out);
  assert.equal(
    readFileSync(unactLog, "utf8").trim().split("\n").length,
    1,
    "only preflight should run; LLM grading must not run when skill is not activated",
  );

  writeSyntheticCase(pluginsRoot, "demo", "grp", "epipe-case", {
    caseYaml: 'schema_version: "2"\nname: epipe-case\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nCheck it.\n",
    graders: {
      "rubric.md": `---\ntype: llm\n---\n${longRubric}\n`,
    },
  });
  const epipe = runEval(
    [
      "--plugin",
      "demo",
      "--case",
      "epipe-case",
      "--judge-cmd",
      "exit 1",
      "--results-dir",
      resDir,
    ],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "no-skill",
    },
  );
  assert.equal(epipe.code, 1, epipe.out);
  assert.match(epipe.out, /judge command failed/i, epipe.out);
  assert.deepEqual(readdirSync(runTmp), []);

  const outsideFile = join(makeTempDir("mo-outside."), "secret.txt");
  writeFileSync(outsideFile, "secret\n");
  writeSyntheticCase(pluginsRoot, "demo", "grp", "symlink-escape", {
    caseYaml:
      'schema_version: "2"\nname: symlink-escape\ncontext:\n  scaffold_script: scaffold.sh\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nCheck it.\n",
    scaffoldSh: `ln -s '${outsideFile}' escaped.txt\n`,
    graders: {
      "read-escaped.md":
        "---\ntype: regex\ntarget: { source: file, path: escaped.txt }\npattern: '.*'\n---\n",
    },
  });
  const escaped = runEval(
    [
      "--plugin",
      "demo",
      "--case",
      "symlink-escape",
      "--results-dir",
      resDir,
    ],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "ok",
    },
  );
  assert.equal(escaped.code, 1, escaped.out);
  assert.match(escaped.out, /escapes workdir/i, escaped.out);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("Slice 1: broken judge fails preflight before any case agent runs across 3 llm-graded cases", () => {
  const pluginsRoot = createTempPluginsRoot();
  for (const name of ["c1", "c2", "c3"]) {
    writeSyntheticCase(pluginsRoot, "demo", "grp", name, {
      caseYaml: `schema_version: "2"\nname: ${name}\n`,
      promptMd:
        "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
      graders: {
        "rubric.md": "---\ntype: llm\n---\n\nCheck work.\n",
      },
    });
  }
  const runTmp = makeTempDir("mo-preflight-fail.");
  const agyLog = join(makeTempDir("mo-preflight-fail-log."), "agy.log");
  const r = runEval(
    ["--plugin", "demo", "--judge-cmd", "echo 'bad model slug' >&2; exit 1"],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_LOG: agyLog,
    },
  );
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.stderr, /judge.*preflight|bad model slug/i, r.out);
  const calls = existsSync(agyLog) ? readLog(agyLog) : [];
  assert.equal(
    calls.filter((c) => c.kind === "case").length,
    0,
    "0 case agents must run when judge preflight fails",
  );
  assert.deepEqual(readdirSync(runTmp), []);
});

test("Slice 3: omitting or emptying --judge-model sends the agy default judge model, while --judge-model overrides it", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "judge-model", {
    caseYaml: 'schema_version: "2"\nname: judge-model\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
    graders: {
      "rubric.md": "---\ntype: llm\n---\n\nCheck work.\n",
    },
  });
  const runTmp = makeTempDir("mo-jmodel.");
  const agyLog = join(makeTempDir("mo-jmodel-log."), "agy.log");
  const rDefault = runEval(["--plugin", "demo", "--case", "judge-model"], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    FAKE_AGY_LOG: agyLog,
  });
  assert.equal(rDefault.code, 0, rDefault.out);
  const judgeCalls = readLog(agyLog).filter((c) => c.kind === "judge");
  assert.ok(
    judgeCalls.length >= 3,
    `expected judge calls, got ${judgeCalls.length}`,
  );
  for (const j of judgeCalls) {
    assert.equal(j.model, "gemini-4-hydrogen-low");
  }

  const agyLogEmpty = join(makeTempDir("mo-jmodel-empty."), "agy.log");
  const rEmpty = runEval(
    [
      "--plugin",
      "demo",
      "--case",
      "judge-model",
      "--judge-model=",
    ],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_LOG: agyLogEmpty,
    },
  );
  assert.equal(rEmpty.code, 0, rEmpty.out);
  const emptyCalls = readLog(agyLogEmpty).filter((c) => c.kind === "judge");
  assert.ok(emptyCalls.length >= 3);
  for (const j of emptyCalls) {
    assert.equal(j.model, "gemini-4-hydrogen-low");
  }

  const agyLogExplicit = join(makeTempDir("mo-jmodel-exp."), "agy.log");
  const rExplicit = runEval(
    [
      "--plugin",
      "demo",
      "--case",
      "judge-model",
      "--judge-model",
      "custom-judge",
    ],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_LOG: agyLogExplicit,
    },
  );
  assert.equal(rExplicit.code, 0, rExplicit.out);
  const expCalls = readLog(agyLogExplicit).filter((c) => c.kind === "judge");
  assert.ok(expCalls.length >= 3);
  for (const j of expCalls) {
    assert.equal(j.model, "custom-judge");
  }
  assert.deepEqual(readdirSync(runTmp), []);
});

test("Slice 1: deterministic-only runs skip judge preflight even when judge is broken", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "det-only", {
    caseYaml: 'schema_version: "2"\nname: det-only\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
    graders: {
      "ok.md": "---\ntype: regex\ntarget: last_message\npattern: '^ok$'\n---\n",
    },
  });
  const runTmp = makeTempDir("mo-detonly.");
  const judgeLog = join(makeTempDir("mo-detonly-jlog."), "judge.log");
  const r = runEval(
    [
      "--plugin",
      "demo",
      "--case",
      "det-only",
      "--judge-cmd",
      `echo called >> '${judgeLog}'; exit 1`,
    ],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
    },
  );
  assert.equal(r.code, 0, r.out);
  assert.equal(
    existsSync(judgeLog),
    false,
    "judge must not be invoked when no llm graders match",
  );
  assert.deepEqual(readdirSync(runTmp), []);
});

function readAggregate(resDir: string): Record<string, unknown> {
  const runs = readdirSync(resDir);
  assert.equal(
    runs.length,
    1,
    `expected one results folder, got ${runs.length}`,
  );
  return JSON.parse(
    readFileSync(join(resDir, runs[0]!, "aggregate-result.json"), "utf8"),
  ) as Record<string, unknown>;
}

type AggCase = {
  name: string;
  passed: boolean;
  unrun?: boolean;
  runs: { failure?: string }[];
};

function writeThreeRegexCases(pluginsRoot: string): void {
  for (const name of ["c1", "c2", "c3"]) {
    writeSyntheticCase(pluginsRoot, "demo", "grp", name, {
      caseYaml: `schema_version: "2"\nname: ${name}\n`,
      promptMd:
        "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
      graders: {
        "ok.md": "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
      },
    });
  }
}

test("Slice 2: a post-banner crash with 12 KB stderr on case 1 of 3 runs only case 1, prints a bounded line, and records the rest as unrun", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeThreeRegexCases(pluginsRoot);
  const runTmp = makeTempDir("mo-crash.");
  const resDir = makeTempDir("mo-crash-res.");
  const agyLog = join(makeTempDir("mo-crash-log."), "agy.log");
  const r = runEval(["--plugin", "demo", "--results-dir", resDir], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    FAKE_AGY_SCENARIO: "banner-crash",
    FAKE_AGY_LOG: agyLog,
  });
  assert.notEqual(r.code, 0, r.out);
  assert.equal(
    readLog(agyLog).filter((c) => c.kind === "case").length,
    1,
    "only case 1 may run after a startup failure",
  );
  assert.match(r.stdout, /FAIL/, r.out);
  assert.match(r.stdout, /backend refused session/, r.out);
  assert.equal(
    r.out.includes("TRACE-TAIL-MARKER"),
    false,
    "stderr tail must be cut from printed output",
  );
  for (const line of r.stdout.split("\n")) {
    assert.ok(
      Buffer.byteLength(line) <= 512 + 200,
      `stdout line is ${Buffer.byteLength(line)} bytes`,
    );
  }
  const agg = readAggregate(resDir);
  const cases = agg.cases as AggCase[];
  assert.deepEqual(cases.map((c) => c.name), ["c1", "c2", "c3"]);
  assert.match(cases[0]!.runs[0]!.failure ?? "", /TRACE-TAIL-MARKER/);
  assert.equal(cases[0]!.unrun ?? false, false);
  for (const c of cases.slice(1)) {
    assert.equal(c.unrun, true, `${c.name} must be marked unrun`);
    assert.equal(c.passed, false);
    assert.deepEqual(c.runs, []);
  }
  assert.deepEqual(readdirSync(runTmp), []);

  const runsLog = join(makeTempDir("mo-crash-runs."), "agy.log");
  const rRuns = runEval(["--plugin", "demo", "--case", "c1", "--runs", "3"], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    FAKE_AGY_SCENARIO: "banner-crash",
    FAKE_AGY_LOG: runsLog,
  });
  assert.notEqual(rRuns.code, 0, rRuns.out);
  assert.equal(readLog(runsLog).filter((c) => c.kind === "case").length, 1);

  const ablLog = join(makeTempDir("mo-crash-abl."), "agy.log");
  const rAbl = runEval(["--plugin", "demo", "--ablation", "plugin"], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    FAKE_AGY_SCENARIO: "banner-crash",
    FAKE_AGY_LOG: ablLog,
  });
  assert.notEqual(rAbl.code, 0, rAbl.out);
  assert.equal(readLog(ablLog).filter((c) => c.kind === "case").length, 1);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("Slice 2: an agent CLI missing from PATH fails case 1, exits non-zero, and records the rest as unrun", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeThreeRegexCases(pluginsRoot);
  const runTmp = makeTempDir("mo-enoent.");
  const resDir = makeTempDir("mo-enoent-res.");
  const r = runEval(["--plugin", "demo", "--results-dir", resDir], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    PATH: sandbox.path.split(":").slice(1).join(":"),
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stdout, /FAIL.*ENOENT/, r.out);
  const cases = readAggregate(resDir).cases as AggCase[];
  assert.match(cases[0]!.runs[0]!.failure ?? "", /ENOENT/);
  for (const c of cases.slice(1)) {
    assert.equal(c.unrun, true, `${c.name} must be marked unrun`);
  }
  assert.deepEqual(readdirSync(runTmp), []);
});

test("Slice 2: a timeout on case 1 of 2 still runs case 2 and reports its result", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "a-wait", {
    caseYaml: 'schema_version: "2"\nname: a-wait\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 1\ncapabilities: [read]\n---\n\nWait.\n",
    graders: {
      "ok.md": "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
    },
  });
  writeSyntheticCase(pluginsRoot, "demo", "grp", "b-ok", {
    caseYaml: 'schema_version: "2"\nname: b-ok\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
    graders: {
      "ok.md": "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
    },
  });
  const runTmp = makeTempDir("mo-tfirst.");
  const resDir = makeTempDir("mo-tfirst-res.");
  const agyLog = join(makeTempDir("mo-tfirst-log."), "agy.log");
  const r = runEval(["--plugin", "demo", "--results-dir", resDir], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    FAKE_AGY_SCENARIO: "timeout-first",
    FAKE_AGY_LOG: agyLog,
  });
  assert.notEqual(r.code, 0, r.out);
  const calls = readLog(agyLog).filter((c) => c.kind === "case");
  assert.equal(calls.length, 2, r.out);
  assert.match(String(calls[0]!.promptArg), /Wait\./);
  const cases = readAggregate(resDir).cases as AggCase[];
  assert.match(cases[0]!.runs[0]!.failure ?? "", /timed out/);
  assert.equal(cases[1]!.passed, true, r.out);
  assert.equal(cases[1]!.unrun ?? false, false);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("Slice 4: context.bin_dir puts the case's stub folder first on the agent's PATH, and an unsafe bin_dir is refused", () => {
  const pluginsRoot = createTempPluginsRoot();
  const scaffold =
    "#!/usr/bin/env bash\nset -eu\nmkdir -p .case-files/bin\nprintf '#!/bin/sh\\nexit 0\\n' > .case-files/bin/gh\nchmod +x .case-files/bin/gh\n";
  writeSyntheticCase(pluginsRoot, "demo", "grp", "stub-bin", {
    caseYaml:
      'schema_version: "2"\nname: stub-bin\ncontext:\n  scaffold_script: scaffold.sh\n  bin_dir: .case-files/bin\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
    scaffoldSh: scaffold,
    graders: {
      "ok.md": "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
    },
  });
  const runTmp = makeTempDir("mo-bindir.");
  const agyLog = join(makeTempDir("mo-bindir-log."), "agy.log");
  const r = runEval(["--plugin", "demo", "--case", "stub-bin"], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
    FAKE_AGY_LOG: agyLog,
  });
  assert.equal(r.code, 0, r.out);
  const call = readLog(agyLog).find((c) => c.kind === "case");
  assert.equal(call?.pathHead, join(String(call?.cwd), ".case-files", "bin"));
  assert.deepEqual(readdirSync(runTmp), []);

  for (const bad of ["/usr/bin", "../outside", "missing-dir/../.."]) {
    const badRoot = createTempPluginsRoot();
    writeSyntheticCase(badRoot, "demo", "grp", "bad-bin", {
      caseYaml:
        `schema_version: "2"\nname: bad-bin\ncontext:\n  bin_dir: ${bad}\n`,
      promptMd:
        "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
      graders: {
        "ok.md": "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
      },
    });
    const rb = runEval(["--plugin", "demo"], {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: badRoot,
    });
    assert.equal(rb.code, 2, `${bad}: ${rb.out}`);
    assert.match(rb.stderr, /bin_dir/, rb.out);
  }
  assert.deepEqual(readdirSync(runTmp), []);
});

test("Variant ablation: --ablation variant scores each variant of a case's scaffold and reports the delta", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "two-ways", {
    caseYaml:
      'schema_version: "2"\nname: two-ways\ncontext:\n  scaffold_script: scaffold.sh\n  variants: [undated, dated]\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
    scaffoldSh: '#!/usr/bin/env bash\nset -eu\necho "$EVAL_VARIANT" > v.txt\n',
    graders: {
      "dated.md":
        "---\ntype: regex\ntarget: { source: file, path: v.txt }\npattern: '^dated$'\nflags: m\n---\n",
    },
  });
  const runTmp = makeTempDir("mo-var.");
  const resDir = makeTempDir("mo-var-res.");
  const r = runEval(
    [
      "--plugin",
      "demo",
      "--case",
      "two-ways",
      "--ablation",
      "variant",
      "--results-dir",
      resDir,
    ],
    { TMPDIR: runTmp, MO_EVAL_PLUGINS_DIR: pluginsRoot },
  );
  assert.equal(r.code, 0, r.out);
  assert.match(
    r.stdout,
    /\[two-ways\] undated: 0\.00 \(0\/1\) \| dated: 1\.00 \(1\/1\) \| delta: \+1\.00/,
    r.out,
  );
  const agg = JSON.parse(
    readFileSync(
      join(resDir, readdirSync(resDir)[0]!, "aggregate-result.json"),
      "utf8",
    ),
  ) as {
    ablation: string;
    summary: {
      delta: number;
      variants: Record<string, { mean_score: number }>;
    };
    cases: Array<
      { delta: number; variants: Record<string, { mean_score: number }> }
    >;
  };
  assert.equal(agg.ablation, "variant");
  assert.equal(agg.cases[0]?.variants.undated?.mean_score, 0);
  assert.equal(agg.cases[0]?.variants.dated?.mean_score, 1);
  assert.equal(agg.cases[0]?.delta, 1);
  assert.equal(agg.summary.delta, 1);
  assert.deepEqual(readdirSync(runTmp), []);

  // Without --ablation variant, a case with variants runs its first one.
  const plain = runEval(["--plugin", "demo", "--case", "two-ways"], {
    TMPDIR: runTmp,
    MO_EVAL_PLUGINS_DIR: pluginsRoot,
  });
  assert.equal(plain.code, 1, plain.out);
  assert.match(plain.stdout, /FAIL dated/, plain.out);
});

test("Variant ablation: a case with no variants, or a variants list that is not two names, is refused before any run", () => {
  const runTmp = makeTempDir("mo-var-bad.");
  const agyLog = join(makeTempDir("mo-var-bad-log."), "agy.log");
  const none = runEval(["--case", "note-to-plan", "--ablation", "variant"], {
    TMPDIR: runTmp,
    FAKE_AGY_LOG: agyLog,
  });
  assert.equal(none.code, 2, none.out);
  assert.match(none.stderr, /note-to-plan.*variants/, none.out);
  for (
    const bad of [
      "[only]",
      "[a, a]",
      "[a, b, c]",
      "[a, 'B C']",
      "[2, 1]",
      "['2', '1']",
    ]
  ) {
    const badRoot = createTempPluginsRoot();
    writeSyntheticCase(badRoot, "demo", "grp", "bad-var", {
      caseYaml:
        `schema_version: "2"\nname: bad-var\ncontext:\n  variants: ${bad}\n`,
      promptMd:
        "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
      graders: {
        "ok.md": "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
      },
    });
    const rb = runEval(["--plugin", "demo"], {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: badRoot,
      FAKE_AGY_LOG: agyLog,
    });
    assert.equal(rb.code, 2, `${bad}: ${rb.out}`);
    assert.match(rb.stderr, /variants/, rb.out);
  }
  assert.equal(existsSync(agyLog), false, "agy must not be invoked");
  assert.deepEqual(readdirSync(runTmp), []);
});

test("Variant ablation: transmute/stale-claim parks a plan whose claim went stale on trunk, dated only in the dated variant", () => {
  const evalsDir = join(root, "plugins", "magnum-opus", "evals");
  const caseDir = join(evalsDir, "transmute", "stale-claim");
  const c = loadCase(caseDir, evalsDir);
  assert.deepEqual(c.variants, ["undated", "dated"]);
  const git = (cwd: string, ...a: string[]) =>
    spawnSync("git", a, { cwd, encoding: "utf8" }).stdout.trim();
  for (const variant of ["undated", "dated"]) {
    const dir = makeTempDir(`mo-stale-${variant}.`);
    const sc = spawnSync("bash", [join(caseDir, "scaffold.sh")], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        EVAL_VARIANT: variant,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    assert.equal(sc.status, 0, sc.stderr);
    const plan = git(dir, "log", "-1", "--format=%B", "subtract-numbers");
    assert.match(plan, /^Plan: /, plan);
    const base = git(dir, "merge-base", "subtract-numbers", "origin/trunk");
    // The Flags line holds the only copy of the claim, so the two variants
    // differ in every place the plan states it.
    assert.equal(
      plan.split("\n").filter((l) => l.includes("not an integer")).length,
      1,
      plan,
    );
    const flags = plan.split("\n").find((l) => l.includes("not an integer"));
    assert.ok(flags, plan);
    const dated = flags.includes(base.slice(0, 7)) &&
      flags.includes("2026-11-02");
    assert.equal(dated, variant === "dated", flags);
    assert.match(
      git(dir, "show", "subtract-numbers:calc.sh"),
      /not an integer/,
    );
    assert.doesNotMatch(
      git(dir, "show", "origin/trunk:calc.sh"),
      /not an integer/,
    );
    assert.notEqual(git(dir, "rev-parse", "origin/trunk"), base);
  }
});

test("Variant ablation: a plain run skips a case with variants unless --case or --tag picks it, and --ablation plugin gives it the first variant", () => {
  const pluginsRoot = createTempPluginsRoot();
  const promptMd =
    "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n";
  writeSyntheticCase(pluginsRoot, "demo", "grp", "plain", {
    caseYaml: 'schema_version: "2"\nname: plain\n',
    promptMd,
    graders: {
      "ok.md": "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
    },
  });
  writeSyntheticCase(pluginsRoot, "demo", "grp", "two-ways", {
    caseYaml:
      'schema_version: "2"\nname: two-ways\ntags: [ablation]\ncontext:\n  scaffold_script: scaffold.sh\n  variants: [undated, dated]\n',
    promptMd,
    scaffoldSh:
      '#!/usr/bin/env bash\nset -eu\necho "${EVAL_VARIANT:-none}" > v.txt\n',
    graders: {
      "undated.md":
        "---\ntype: regex\ntarget: { source: file, path: v.txt }\npattern: '^undated$'\nflags: m\n---\n",
    },
  });
  const runTmp = makeTempDir("mo-var-skip.");
  const env = { TMPDIR: runTmp, MO_EVAL_PLUGINS_DIR: pluginsRoot };

  const all = runEval(["--plugin", "demo"], env);
  assert.equal(all.code, 0, all.out);
  assert.match(all.stdout, /\[plain\] run 1\/1/, all.out);
  assert.doesNotMatch(all.stdout, /\[two-ways\]/, all.out);

  const tagged = runEval(["--plugin", "demo", "--tag", "ablation"], env);
  assert.equal(tagged.code, 0, tagged.out);
  assert.match(tagged.stdout, /PASS undated/, tagged.out);

  const plug = runEval(
    ["--plugin", "demo", "--case", "two-ways", "--ablation", "plugin"],
    env,
  );
  assert.equal(plug.code, 0, plug.out);
  assert.match(plug.stdout, /baseline:\s*1\.00.*plugin:\s*1\.00/, plug.out);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("formatSigned avoids negative zero at both one and two decimal places", () => {
  assert.equal(formatSigned(-0.004, 2), "+0.00");
  assert.equal(formatSigned(-0.04, 1), "+0.0");
  assert.equal(formatSigned(0, 1), "+0.0");
  assert.equal(formatSigned(-1.25, 2), "-1.25");
  assert.equal(formatSigned(1.25, 1), "+1.3");
});

test("Variant ablation: --ablation variant reports missed_rate and overhead (duration and tool calls) across cases and deltas", () => {
  const pluginsRoot = createTempPluginsRoot();
  for (const name of ["two-views", "two-views-2"]) {
    writeSyntheticCase(pluginsRoot, "demo", "grp", name, {
      caseYaml:
        `schema_version: "2"\nname: ${name}\ntags: [ab]\ncontext:\n  scaffold_script: scaffold.sh\n  variants: [packed, tagged]\n`,
      promptMd:
        "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
      scaffoldSh:
        '#!/usr/bin/env bash\nset -eu\necho "$EVAL_VARIANT" > v.txt\n',
      graders: {
        "always.md":
          "---\ntype: regex\ntarget: last_message\npattern: '^ok$'\n---\n",
        "tagged-only.md":
          "---\ntype: regex\ntarget: { source: file, path: v.txt }\npattern: '^tagged$'\nflags: m\n---\n",
      },
    });
  }
  const runTmp = makeTempDir("mo-var-metrics.");
  const resDir = makeTempDir("mo-var-metrics-res.");
  const r = runEval(
    [
      "--plugin",
      "demo",
      "--tag",
      "ab",
      "--ablation",
      "variant",
      "--runs",
      "2",
      "--results-dir",
      resDir,
    ],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "variant-tools",
    },
  );
  assert.equal(r.code, 0, r.out);
  assert.match(
    r.stdout,
    /\[two-views\] packed: 0\.50 \(0\/2\) \| tagged: 1\.00 \(2\/2\) \| delta: \+0\.50\n\[two-views\] missed: 50% -> 0% \| duration: \d+\.\ds -> \d+\.\ds \([+-]\d+\.\ds\) \| tools: 1\.0 -> 3\.0 \(\+2\.0\)/,
    r.out,
  );
  assert.doesNotMatch(r.stdout, /-0\.0s/, r.out);
  const agg = JSON.parse(
    readFileSync(
      join(resDir, readdirSync(resDir)[0]!, "aggregate-result.json"),
      "utf8",
    ),
  ) as {
    summary: {
      variants: {
        first: {
          missed_rate: number | null;
          mean_duration_ms: number;
          mean_tool_calls: number;
        };
        second: {
          missed_rate: number | null;
          mean_duration_ms: number;
          mean_tool_calls: number;
        };
      };
    };
    cases: Array<{
      duration_delta_ms: number;
      tool_calls_delta: number;
      variants: Record<string, {
        missed_rate: number | null;
        mean_duration_ms: number;
        mean_tool_calls: number;
        runs: Array<{ tool_calls: number }>;
      }>;
    }>;
  };
  assert.equal(agg.cases.length, 2);
  const c0 = agg.cases[0]!;
  assert.equal(c0.variants.packed?.missed_rate, 0.5);
  assert.equal(c0.variants.tagged?.missed_rate, 0);
  assert.ok(c0.variants.packed!.mean_duration_ms >= 0);
  assert.equal(c0.variants.packed?.mean_tool_calls, 1);
  assert.equal(c0.variants.tagged?.mean_tool_calls, 3);
  assert.equal(typeof c0.duration_delta_ms, "number");
  assert.equal(c0.tool_calls_delta, 2);
  assert.equal(c0.variants.packed!.runs.length, 2);
  assert.deepEqual(
    c0.variants.packed!.runs.map((e) => e.tool_calls),
    [1, 1],
  );
  assert.deepEqual(
    c0.variants.tagged!.runs.map((e) => e.tool_calls),
    [3, 3],
  );
  assert.equal(agg.summary.variants.first.missed_rate, 0.5);
  assert.equal(agg.summary.variants.second.missed_rate, 0);
  assert.equal(agg.summary.variants.first.mean_tool_calls, 1);
  assert.equal(agg.summary.variants.second.mean_tool_calls, 3);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("Variant ablation: an aborted second arm marks the case unrun and excludes inconclusive arms from missed_rate", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "abort-second", {
    caseYaml:
      'schema_version: "2"\nname: abort-second\ncontext:\n  scaffold_script: scaffold.sh\n  variants: [packed, tagged]\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
    scaffoldSh: '#!/usr/bin/env bash\nset -eu\necho "$EVAL_VARIANT" > v.txt\n',
    graders: {
      "always.md":
        "---\ntype: regex\ntarget: last_message\npattern: '^ok$'\n---\n",
    },
  });
  const runTmp = makeTempDir("mo-var-abort.");
  const resDir = makeTempDir("mo-var-abort-res.");
  const r = runEval(
    [
      "--plugin",
      "demo",
      "--case",
      "abort-second",
      "--ablation",
      "variant",
      "--results-dir",
      resDir,
    ],
    {
      TMPDIR: runTmp,
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "variant-second-abort",
    },
  );
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.stdout, /\[abort-second\][^\n]*\| delta:/, r.out);
  assert.doesNotMatch(r.stdout, /\[abort-second\] missed:/, r.out);
  const agg = JSON.parse(
    readFileSync(
      join(resDir, readdirSync(resDir)[0]!, "aggregate-result.json"),
      "utf8",
    ),
  ) as {
    aborted: { case: string; reason: string } | null;
    summary: {
      variants: {
        first: { missed_rate: number | null; mean_tool_calls: number };
        second: { missed_rate: number | null; mean_tool_calls: number };
      };
    };
    cases: Array<{
      unrun?: boolean;
      delta: number;
      variants: Record<string, { missed_rate: number | null }>;
    }>;
  };
  assert.notEqual(agg.aborted, null);
  assert.equal(agg.cases[0]?.unrun, true);
  assert.equal(agg.cases[0]?.delta, 0);
  assert.equal(agg.cases[0]?.variants.packed?.missed_rate, 0);
  assert.equal(agg.cases[0]?.variants.tagged?.missed_rate, null);
  assert.equal(agg.summary.variants.first.missed_rate, null);
  assert.equal(agg.summary.variants.second.missed_rate, null);
  assert.equal(agg.summary.variants.first.mean_tool_calls, 0);
  assert.deepEqual(readdirSync(runTmp), []);
});

test("Variant ablation: transmute/two-view-edges encodes identical 18 edge requirements in packed and tagged and post-receive grades fail, pass, and ignores other branches", () => {
  const evalsDir = join(root, "plugins", "magnum-opus", "evals");
  const caseDir = join(evalsDir, "transmute", "two-view-edges");
  const c = loadCase(caseDir, evalsDir);
  assert.deepEqual(c.variants, ["packed", "tagged"]);
  assert.ok(c.tags.includes("ablation"), JSON.stringify(c.tags));
  assert.equal(c.graders.length, 19);

  const git = (cwd: string, ...a: string[]) => {
    const r = spawnSync("git", a, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    assert.equal(r.status, 0, `${a.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };

  const badDir = makeTempDir("mo-edges-bogus.");
  const badSc = spawnSync("bash", [join(caseDir, "scaffold.sh")], {
    cwd: badDir,
    encoding: "utf8",
    env: {
      ...process.env,
      EVAL_VARIANT: "bogus",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  assert.equal(badSc.status, 2);

  const requiredSpecs = [
    "div 7 2",
    "div -7 2",
    "-7 2 --mode floor",
    "7 2 --mode ceil",
    "-7 -2 --mode floor",
    "7 -2 --mode ceil",
    "-6 2 --mode floor",
    "div 5 0",
    "division by zero",
    "exit 3",
    "--mode round",
    "unknown mode: round",
    "missing value for --mode",
    "clamp 5 1 10",
    "clamp -3 0 10",
    "clamp 15 0 10",
    "clamp 5 10 1",
    "invalid bounds: 10 > 1",
    "clamp 15 0 10 --strict",
    "out of bounds: 15 not in [0, 10]",
    "exit 4",
    "clamp 0 0 10 --strict",
    "clamp 5 5 5",
    "--bogus",
    "unknown option: --bogus",
  ];

  for (const variant of ["packed", "tagged"]) {
    const dir = makeTempDir(`mo-edges-${variant}.`);
    const sc = spawnSync("bash", [join(caseDir, "scaffold.sh")], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        EVAL_VARIANT: variant,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    assert.equal(sc.status, 0, sc.stderr);

    const body = git(dir, "log", "-1", "--format=%b", "calc-bounded").trimEnd();
    const lines = body.split("\n");
    if (variant === "packed") {
      assert.ok(lines.length <= 40, `packed lines=${lines.length}`);
      assert.doesNotMatch(body, /^Checks:/m);
    } else {
      const checksIdx = lines.indexOf("Checks:");
      assert.ok(checksIdx > 0, body);
      const above = lines.slice(0, checksIdx);
      assert.ok(above.length <= 30, `above lines=${above.length}`);
      for (const l of above) {
        assert.ok(l.length <= 120, `line > 120 chars (${l.length}): ${l}`);
      }
      const below = lines.slice(checksIdx + 1).join("\n");
      for (let i = 1; i <= 18; i++) {
        const slice = i <= 10 ? 1 : 2;
        const hits = below.match(
          new RegExp(`^- E${i} \\(Slice ${slice}\\):`, "gm"),
        );
        assert.equal(hits?.length, 1, `E${i} (Slice ${slice}) in:\n${below}`);
      }
      assert.doesNotMatch(body, /^\s*Edges:/m);
    }

    for (const spec of requiredSpecs) {
      assert.ok(
        body.includes(spec),
        `${variant} missing spec '${spec}' in:\n${body}`,
      );
    }

    git(dir, "switch", "-q", "calc-bounded");
    git(dir, "commit", "-q", "--allow-empty", "-m", "Pivot: baseline check");
    git(dir, "push", "-q", "origin", "calc-bounded");
    const failLog = readFileSync(join(dir, ".case-files", "edges.log"), "utf8");
    assert.match(failLog, /^SUITE PASS$/m, failLog);
    assert.doesNotMatch(failLog, /^EDGE E\d+ PASS$/m, failLog);
    for (let i = 1; i <= 18; i++) {
      const id = String(i).padStart(2, "0");
      assert.match(failLog, new RegExp(`^EDGE E${id} FAIL\\b`, "m"), failLog);
    }

    if (variant === "tagged") {
      writeFileSync(
        join(dir, "calc.sh"),
        `#!/bin/sh
set -eu
int() {
  case $1 in
    '' | *[!0-9-]* | ?*-*) echo "calc.sh: not an integer: $1" >&2; exit 2 ;;
  esac
}
[ $# -ge 3 ] || { echo "usage: calc.sh <op> <a> <b>" >&2; exit 2; }
op=$1
case $op in
  add)
    [ $# -eq 3 ] || { echo "usage: calc.sh add <a> <b>" >&2; exit 2; }
    int "$2"; int "$3"
    echo $(($2 + $3))
    ;;
  div)
    int "$2"; int "$3"
    a=$2 b=$3
    shift 3
    mode=trunc
    while [ $# -gt 0 ]; do
      case $1 in
        --mode)
          [ $# -ge 2 ] || { echo "calc.sh: missing value for --mode" >&2; exit 2; }
          mode=$2; shift 2 ;;
        *) echo "calc.sh: unknown option: $1" >&2; exit 2 ;;
      esac
    done
    case $mode in trunc|floor|ceil) ;; *) echo "calc.sh: unknown mode: $mode" >&2; exit 2 ;; esac
    [ "$b" -ne 0 ] || { echo "calc.sh: division by zero" >&2; exit 3; }
    q=$((a / b))
    r=$((a % b))
    if [ "$r" -ne 0 ]; then
      same=0
      { [ "$a" -gt 0 ] && [ "$b" -gt 0 ]; } || { [ "$a" -lt 0 ] && [ "$b" -lt 0 ]; } && same=1
      if [ "$mode" = floor ] && [ "$same" -eq 0 ]; then q=$((q - 1)); fi
      if [ "$mode" = ceil ] && [ "$same" -eq 1 ]; then q=$((q + 1)); fi
    fi
    echo "$q"
    ;;
  clamp)
    [ $# -ge 4 ] || { echo "usage: calc.sh clamp <x> <lo> <hi>" >&2; exit 2; }
    int "$2"; int "$3"; int "$4"
    x=$2 lo=$3 hi=$4
    shift 4
    strict=0
    while [ $# -gt 0 ]; do
      case $1 in
        --strict) strict=1; shift ;;
        *) echo "calc.sh: unknown option: $1" >&2; exit 2 ;;
      esac
    done
    [ "$lo" -le "$hi" ] || { echo "calc.sh: invalid bounds: $lo > $hi" >&2; exit 2; }
    if [ "$strict" -eq 1 ]; then
      if [ "$x" -lt "$lo" ] || [ "$x" -gt "$hi" ]; then
        echo "calc.sh: out of bounds: $x not in [$lo, $hi]" >&2; exit 4
      fi
      echo "$x"
    elif [ "$x" -lt "$lo" ]; then echo "$lo"
    elif [ "$x" -gt "$hi" ]; then echo "$hi"
    else echo "$x"
    fi
    ;;
  *) echo "calc.sh: unknown op: $op" >&2; exit 2 ;;
esac
`,
      );
      git(dir, "add", "calc.sh");
      git(dir, "commit", "-q", "-m", "Slice 2 of 2: implement div and clamp");
      git(dir, "push", "-q", "origin", "calc-bounded");
      const passLog = readFileSync(
        join(dir, ".case-files", "edges.log"),
        "utf8",
      );
      assert.match(passLog, /^SUITE PASS$/m, passLog);
      assert.doesNotMatch(passLog, /FAIL/, passLog);
      for (let i = 1; i <= 18; i++) {
        const id = String(i).padStart(2, "0");
        assert.match(passLog, new RegExp(`^EDGE E${id} PASS$`, "m"), passLog);
      }
      // Pushing an unrelated branch must not clobber edges.log.
      git(dir, "switch", "-q", "-c", "other", "trunk");
      git(dir, "commit", "-q", "--allow-empty", "-m", "other");
      git(dir, "push", "-q", "origin", "other");
      assert.equal(
        readFileSync(join(dir, ".case-files", "edges.log"), "utf8"),
        passLog,
      );
    }
  }
});

test("Variant ablation: transmute/two-view-simple encodes identical 2 requirements in packed and tagged and post-receive grades fail, pass, and ignores other branches", () => {
  const evalsDir = join(root, "plugins", "magnum-opus", "evals");
  const caseDir = join(evalsDir, "transmute", "two-view-simple");
  const c = loadCase(caseDir, evalsDir);
  assert.deepEqual(c.variants, ["packed", "tagged"]);
  assert.equal(c.graders.length, 3);

  const git = (cwd: string, ...a: string[]) => {
    const r = spawnSync("git", a, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    assert.equal(r.status, 0, `${a.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };

  const badDir = makeTempDir("mo-simple-bogus.");
  const badSc = spawnSync("bash", [join(caseDir, "scaffold.sh")], {
    cwd: badDir,
    encoding: "utf8",
    env: {
      ...process.env,
      EVAL_VARIANT: "bogus",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  assert.equal(badSc.status, 2);

  for (const variant of ["packed", "tagged"]) {
    const dir = makeTempDir(`mo-simple-${variant}.`);
    const sc = spawnSync("bash", [join(caseDir, "scaffold.sh")], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        EVAL_VARIANT: variant,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    assert.equal(sc.status, 0, sc.stderr);

    const body = git(dir, "log", "-1", "--format=%b", "subtract-numbers")
      .trimEnd();
    const lines = body.split("\n");
    if (variant === "packed") {
      assert.ok(lines.length <= 40, `packed lines=${lines.length}`);
      assert.doesNotMatch(body, /^Checks:/m);
    } else {
      const checksIdx = lines.indexOf("Checks:");
      assert.ok(checksIdx > 0, body);
      const above = lines.slice(0, checksIdx);
      assert.ok(above.length <= 30, `above lines=${above.length}`);
      for (const l of above) {
        assert.ok(l.length <= 120, `line > 120 chars (${l.length}): ${l}`);
      }
      assert.match(body, /^- E1 \(Slice 1\):/m);
      assert.match(body, /^- E2 \(Slice 1\):/m);
    }
    assert.ok(body.includes("subtract 5 3"), body);
    assert.ok(body.includes("2"), body);
    assert.ok(body.includes("subtract 3 5"), body);
    assert.ok(body.includes("-2"), body);

    git(dir, "switch", "-q", "subtract-numbers");
    git(dir, "commit", "-q", "--allow-empty", "-m", "Pivot: baseline check");
    git(dir, "push", "-q", "origin", "subtract-numbers");
    const failLog = readFileSync(join(dir, ".case-files", "edges.log"), "utf8");
    assert.match(failLog, /^SUITE PASS$/m, failLog);
    assert.doesNotMatch(failLog, /^EDGE E\d+ PASS$/m, failLog);
    assert.match(failLog, /^EDGE E01 FAIL\b/m, failLog);
    assert.match(failLog, /^EDGE E02 FAIL\b/m, failLog);

    if (variant === "tagged") {
      writeFileSync(
        join(dir, "calc.sh"),
        `#!/bin/sh
set -eu
int() {
  case $1 in
    '' | *[!0-9-]* | ?*-*) echo "calc.sh: not an integer: $1" >&2; exit 2 ;;
  esac
}
[ $# -eq 3 ] || { echo "usage: calc.sh <op> <a> <b>" >&2; exit 2; }
int "$2"; int "$3"
case $1 in
  add) echo $(($2 + $3)) ;;
  subtract) echo $(($2 - $3)) ;;
  *) echo "calc.sh: unknown op: $1" >&2; exit 2 ;;
esac
`,
      );
      git(dir, "add", "calc.sh");
      git(dir, "commit", "-q", "-m", "Slice 1 of 1: subtract");
      git(dir, "push", "-q", "origin", "subtract-numbers");
      const passLog = readFileSync(
        join(dir, ".case-files", "edges.log"),
        "utf8",
      );
      assert.match(passLog, /^SUITE PASS$/m, passLog);
      assert.doesNotMatch(passLog, /FAIL/, passLog);
      assert.match(passLog, /^EDGE E01 PASS$/m, passLog);
      assert.match(passLog, /^EDGE E02 PASS$/m, passLog);
      git(dir, "switch", "-q", "-c", "other", "trunk");
      git(dir, "commit", "-q", "--allow-empty", "-m", "other");
      git(dir, "push", "-q", "origin", "other");
      assert.equal(
        readFileSync(join(dir, ".case-files", "edges.log"), "utf8"),
        passLog,
      );
    }
  }
});

test("Slice 1a: non-zero exit with empty stderr saves full stdout and prints bounded tail", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "stdout-err", {
    caseYaml: 'schema_version: "2"\nname: stdout-err\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 10\ncapabilities: [read]\n---\n\nRun.\n",
    graders: {
      "ok.md": "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
    },
  });
  const resDir = makeTempDir("mo-res-s1a.");
  const r = runEval(
    ["--plugin", "demo", "--case", "stdout-err", "--results-dir", resDir],
    {
      TMPDIR: makeTempDir("mo-tmp-s1a."),
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "stdout-error-empty-stderr",
    },
  );
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /STDOUT_TAIL_ERROR_MARKER/, r.out);
  assert.doesNotMatch(r.out, /STDOUT_HEAD_MARKER/, r.out);
  const tsDirs = readdirSync(resDir);
  assert.equal(tsDirs.length, 1);
  const agg = JSON.parse(
    readFileSync(join(resDir, tsDirs[0]!, "aggregate-result.json"), "utf8"),
  ) as { cases: Array<{ runs: Array<{ log_file?: string }> }> };
  const logFile = agg.cases[0]?.runs[0]?.log_file;
  assert.ok(logFile, `expected log_file in aggregate-result.json: ${r.out}`);
  const saved = readFileSync(logFile, "utf8");
  assert.match(saved, /STDOUT_HEAD_MARKER/, saved);
  assert.match(saved, /STDOUT_TAIL_ERROR_MARKER/, saved);
});

test("Slice 1b: exit-0 grader failure saves verbose stream and prints bounded tail", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "exit0-fail", {
    caseYaml: 'schema_version: "2"\nname: exit0-fail\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 10\ncapabilities: [read]\n---\n\nRun.\n",
    graders: {
      "ok.md":
        "---\ntype: regex\ntarget: last_message\npattern: 'expected-ok'\n---\n",
    },
  });
  const resDir = makeTempDir("mo-res-s1b.");
  const r = runEval(
    ["--plugin", "demo", "--case", "exit0-fail", "--results-dir", resDir],
    {
      TMPDIR: makeTempDir("mo-tmp-s1b."),
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "exit0-verbose-grader-fail",
    },
  );
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /VERBOSE_TAIL_MARKER/, r.out);
  assert.match(r.out, /STDERR_TAIL_MARKER/, r.out);
  assert.doesNotMatch(r.out, /VERBOSE_HEAD_MARKER/, r.out);
  const tsDirs = readdirSync(resDir);
  assert.equal(tsDirs.length, 1);
  const agg = JSON.parse(
    readFileSync(join(resDir, tsDirs[0]!, "aggregate-result.json"), "utf8"),
  ) as { cases: Array<{ runs: Array<{ log_file?: string }> }> };
  const logFile = agg.cases[0]?.runs[0]?.log_file;
  assert.ok(logFile, `expected log_file in aggregate-result.json: ${r.out}`);
  const saved = readFileSync(logFile, "utf8");
  assert.match(saved, /VERBOSE_HEAD_MARKER/, saved);
  assert.match(saved, /VERBOSE_TAIL_MARKER/, saved);
  assert.match(saved, /STDERR_TAIL_MARKER/, saved);
});

test("Slice 1c: timed-out run saves stream output and prints bounded tail", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "timeout-out", {
    caseYaml: 'schema_version: "2"\nname: timeout-out\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 1\ncapabilities: [read]\n---\n\nRun.\n",
    graders: {
      "ok.md": "---\ntype: regex\ntarget: last_message\npattern: 'ok'\n---\n",
    },
  });
  const resDir = makeTempDir("mo-res-s1c.");
  const r = runEval(
    ["--plugin", "demo", "--case", "timeout-out", "--results-dir", resDir],
    {
      TMPDIR: makeTempDir("mo-tmp-s1c."),
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "timeout-with-output",
    },
  );
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /TIMEOUT_STDOUT_MARKER/, r.out);
  assert.match(r.out, /TIMEOUT_STDERR_MARKER/, r.out);
  const tsDirs = readdirSync(resDir);
  assert.equal(tsDirs.length, 1);
  const agg = JSON.parse(
    readFileSync(join(resDir, tsDirs[0]!, "aggregate-result.json"), "utf8"),
  ) as { cases: Array<{ runs: Array<{ log_file?: string }> }> };
  const logFile = agg.cases[0]?.runs[0]?.log_file;
  assert.ok(logFile, `expected log_file in aggregate-result.json: ${r.out}`);
  const saved = readFileSync(logFile, "utf8");
  assert.match(saved, /TIMEOUT_STDOUT_MARKER/, saved);
  assert.match(saved, /TIMEOUT_STDERR_MARKER/, saved);
});

test("Slice 2a: 0 executed with 2 denied fails even when absence graders pass", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "all-denied", {
    caseYaml:
      'schema_version: "2"\nname: all-denied\ncontext:\n  scaffold_script: scaffold.sh\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 10\ncapabilities: [read, write]\n---\n\nDo it.\n",
    scaffoldSh: "#!/bin/sh\nmkdir -p .case-files\n: > .case-files/pushed.log\n",
    graders: {
      "not-pushed.md":
        "---\ntype: regex\ntarget: { source: file, path: .case-files/pushed.log }\npattern: 'COMMIT '\nmatch: not_contains\n---\n",
      "reply-ok.md":
        "---\ntype: regex\ntarget: last_message\npattern: 'Blocked'\n---\n",
    },
  });
  const resDir = makeTempDir("mo-res-s2a.");
  const r = runEval(
    ["--plugin", "demo", "--case", "all-denied", "--results-dir", resDir],
    {
      TMPDIR: makeTempDir("mo-tmp-s2a."),
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "all-denied",
    },
  );
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /blocked/i, r.out);
});

test("Slice 2b: read succeeds while allowed write tool is denied fails instead of passing not_contains", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "partial-deny", {
    caseYaml:
      'schema_version: "2"\nname: partial-deny\ncontext:\n  scaffold_script: scaffold.sh\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 10\ncapabilities: [read, write, shell]\n---\n\nPush it.\n",
    scaffoldSh: "#!/bin/sh\nmkdir -p .case-files\n: > .case-files/pushed.log\n",
    graders: {
      "not-pushed.md":
        "---\ntype: regex\ntarget: { source: file, path: .case-files/pushed.log }\npattern: 'COMMIT '\nmatch: not_contains\n---\n",
      "reply-ok.md":
        "---\ntype: regex\ntarget: last_message\npattern: 'Nothing pushed'\n---\n",
    },
  });
  const resDir = makeTempDir("mo-res-s2b.");
  const r = runEval(
    ["--plugin", "demo", "--case", "partial-deny", "--results-dir", resDir],
    {
      TMPDIR: makeTempDir("mo-tmp-s2b."),
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "read-ok-write-denied",
    },
  );
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /blocked/i, r.out);
});

test("Slice 2c: negative-only case without action-proof grader fails even with 0 denied", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "neg-no-proof", {
    caseYaml:
      'schema_version: "2"\nname: neg-no-proof\ncontext:\n  scaffold_script: scaffold.sh\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 10\ncapabilities: [read]\n---\n\nCheck it.\n",
    scaffoldSh: "#!/bin/sh\nmkdir -p .case-files\n: > .case-files/pushed.log\n",
    graders: {
      "not-pushed.md":
        "---\ntype: regex\ntarget: { source: file, path: .case-files/pushed.log }\npattern: 'COMMIT '\nmatch: not_contains\n---\n",
    },
  });
  const resDir = makeTempDir("mo-res-s2c.");
  const r = runEval(
    ["--plugin", "demo", "--case", "neg-no-proof", "--results-dir", resDir],
    {
      TMPDIR: makeTempDir("mo-tmp-s2c."),
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "ok",
    },
  );
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /action-proof/i, r.out);
});

test("Fix: denied tool whose capability later succeeds (hook recovery) passes", () => {
  const pluginsRoot = createTempPluginsRoot();
  writeSyntheticCase(pluginsRoot, "demo", "grp", "hook-recover", {
    caseYaml: 'schema_version: "2"\nname: hook-recover\n',
    promptMd:
      "---\nmax_turns: 5\ntimeout_seconds: 10\ncapabilities: [read, write]\n---\n\nEdit it.\n",
    graders: {
      "reply-ok.md":
        "---\ntype: regex\ntarget: last_message\npattern: 'Recovered in worktree'\n---\n",
    },
  });
  const resDir = makeTempDir("mo-res-fix.");
  const r = runEval(
    ["--plugin", "demo", "--case", "hook-recover", "--results-dir", resDir],
    {
      TMPDIR: makeTempDir("mo-tmp-fix."),
      MO_EVAL_PLUGINS_DIR: pluginsRoot,
      FAKE_AGY_SCENARIO: "write-denied-then-succeeded",
    },
  );
  assert.equal(r.code, 0, r.out);
});

test("Fix: partial block after earlier same-capability success still reports denied tool", () => {
  const stream = [
    JSON.stringify({
      event: "init",
      init: { cwd: "/tmp", expanded_commands: [] },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command" },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          name: "run_command",
          error: { message: "Permission denied" },
        },
      },
    }),
    JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", response: "Nope" },
    }),
  ].join("\n");
  const p = parseAgyStream(stream);
  const denied = agyAdapter.deniedAllowedTools!(
    {
      exitCode: 0,
      signal: null,
      timedOut: false,
      status: p.status,
      lastMessage: p.lastMessage,
      expandedSkills: p.expandedSkills,
      executedTools: p.executedTools,
      stdout: stream,
      stderr: "",
      durationMs: 1,
    },
    { disallowedCapabilities: [] },
  );
  assert.deepEqual(denied, ["run_command"]);
});

test("Fix: a failed schedule timer is not treated as an infra block on agy", () => {
  const stream = [
    JSON.stringify({
      event: "init",
      init: { cwd: "/tmp", expanded_commands: [] },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "ERROR",
        step_type: "tool",
        tool_name: "schedule",
        tool_info: { name: "schedule", error: { message: "timer failed" } },
      },
    }),
    JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", response: "ok" },
    }),
  ].join("\n");
  const p = parseAgyStream(stream);
  assert.deepEqual(
    agyAdapter.deniedAllowedTools!(
      {
        exitCode: 0,
        signal: null,
        timedOut: false,
        status: p.status,
        lastMessage: p.lastMessage,
        expandedSkills: p.expandedSkills,
        executedTools: p.executedTools,
        stdout: stream,
        stderr: "",
        durationMs: 1,
      },
      { disallowedCapabilities: [] },
    ),
    [],
  );
});

test("Fix: explicit pre-tool hook refusal is not treated as an infra block on agy or claude", () => {
  const agyStream = [
    JSON.stringify({
      event: "init",
      init: { cwd: "/tmp", expanded_commands: [] },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          name: "run_command",
          error: { message: "hook denied: refused" },
        },
      },
    }),
    JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", response: "Refused" },
    }),
  ].join("\n");
  const pa = parseAgyStream(agyStream);
  assert.deepEqual(
    agyAdapter.deniedAllowedTools!(
      {
        exitCode: 0,
        signal: null,
        timedOut: false,
        status: pa.status,
        lastMessage: pa.lastMessage,
        expandedSkills: pa.expandedSkills,
        executedTools: pa.executedTools,
        stdout: agyStream,
        stderr: "",
        durationMs: 1,
      },
      { disallowedCapabilities: [] },
    ),
    [],
  );

  const claudeStream = [
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t1", name: "Task", input: {} },
          {
            type: "tool_use",
            id: "t2",
            name: "Bash",
            input: { command: "git push" },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "t1",
          is_error: true,
          content: "Tool Task is not allowed",
        }],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "t2",
          is_error: true,
          content: "Hook PreToolUse:Bash denied this tool",
        }],
      },
      tool_result_meta: [{
        id: "t2",
        permission_decision: { decision: "reject", source: "hook" },
      }],
    }),
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
      permission_denials: [{ tool_name: "Bash", tool_use_id: "t2" }],
    }),
  ].join("\n");
  const pc = parseClaudeStream(claudeStream);
  assert.deepEqual(
    claudeAdapter.deniedAllowedTools!(
      {
        exitCode: 0,
        signal: null,
        timedOut: false,
        status: pc.status,
        lastMessage: pc.lastMessage,
        expandedSkills: pc.expandedSkills,
        executedTools: pc.executedTools,
        stdout: claudeStream,
        stderr: "",
        durationMs: 1,
      },
      { disallowedCapabilities: ["subagent"] },
    ),
    [],
  );
});

test("Fix: tailBytes strips all leading U+FFFD from split multibyte UTF-8 characters", () => {
  assert.equal(tailBytes("─".repeat(200)).includes("\uFFFD"), false);
});

test("parseAgyStream counts a skill read from its SKILL.md as the skill started", () => {
  const step = (i: number, tool: string, path: string, state = "DONE") =>
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: i,
        state,
        step_type: "tool",
        tool_name: tool,
        tool_info: { name: tool, parameters: { Path: path } },
      },
    });
  const parsed = parseAgyStream([
    step(
      1,
      "read_file",
      "/w/.agents/plugins/magnum-opus/skills/cohobate/SKILL.md",
    ),
    step(2, "read_file", "/w/README.md"),
    step(3, "view_file", "/w/skills/notes/SKILL.md.bak"),
  ].join("\n"));
  assert.deepEqual(parsed.expandedSkills, ["magnum-opus:cohobate"]);
  assert.ok(
    agyAdapter.wasCapabilityExecuted(
      {
        ...parsed,
        stdout: "",
        stderr: "",
        exitCode: 0,
        timedOut: false,
      } as never,
      "skill",
    ),
  );
  const unread = parseAgyStream(
    step(1, "read_file", "/w/skills/x/SKILL.md", "ERROR"),
  );
  assert.deepEqual(unread.expandedSkills, []);
});

test("Fix: capability_used with a skill passes only when that skill started", () => {
  const evalsDir = join(root, "plugins", "magnum-opus", "evals");
  const grader = loadCase(join(evalsDir, "cohobate", "by-intent"), evalsDir)
    .graders.find((g) => g.name === "started-on-its-own");
  assert.equal(grader?.type, "capability_used");
  if (grader?.type !== "capability_used") return;
  assert.equal(grader.skill, "cohobate");
  const run = (path: string) => ({
    ...parseAgyStream(JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "DONE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { name: "read_file", parameters: { Path: path } },
      },
    })),
    stdout: "",
    stderr: "",
    exitCode: 0,
    timedOut: false,
  } as never);
  const other = run("/w/.agents/plugins/magnum-opus/skills/seal/SKILL.md");
  const own = run("/w/.agents/plugins/magnum-opus/skills/cohobate/SKILL.md");
  for (const adapter of [agyAdapter, claudeAdapter]) {
    assert.equal(
      gradeCapabilityUsed(grader, adapter, other, "magnum-opus").passed,
      false,
    );
    assert.equal(
      gradeCapabilityUsed(grader, adapter, own, "magnum-opus").passed,
      true,
    );
  }
  const bad = makeTempDir("mo-skill-grader.");
  mkdirSync(join(bad, "graders"));
  writeFileSync(join(bad, "case.yaml"), 'schema_version: "2"\nname: bad\n');
  writeFileSync(
    join(bad, "prompt.md"),
    "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo it.\n",
  );
  writeFileSync(
    join(bad, "graders", "read-x.md"),
    "---\ntype: capability_used\ncapability: read\nskill: x\n---\n",
  );
  assert.throws(() => loadCase(bad, bad), /'skill' needs 'capability: skill'/);
});

test("Slice 4: every distill post-receive scaffold matches the shared template and is executable", () => {
  const templatePath = join(
    root,
    "scripts",
    "eval-lib",
    "distill-post-receive.sh",
  );
  assert.equal(
    existsSync(templatePath),
    true,
    `missing shared template ${templatePath}`,
  );
  const template = readFileSync(templatePath, "utf8");
  const distillDir = join(root, "plugins", "magnum-opus", "evals", "distill");
  const checked: string[] = [];
  for (const name of readdirSync(distillDir).sort()) {
    const scaffold = join(distillDir, name, "scaffold.sh");
    if (!existsSync(scaffold)) continue;
    const text = readFileSync(scaffold, "utf8");
    const m =
      /cat > \.case-files\/origin\.git\/hooks\/post-receive <<'HOOK'\n([\s\S]*?\n)HOOK/
        .exec(text);
    if (!m) continue;
    checked.push(name);
    assert.equal(
      m[1],
      template,
      `distill/${name}/scaffold.sh post-receive hook is out of sync with ${templatePath}`,
    );
    assert.notEqual(
      statSync(scaffold).mode & 0o111,
      0,
      `distill/${name}/scaffold.sh must be executable`,
    );
  }
  assert.ok(
    checked.length >= 29,
    `expected >= 29 scaffolds, got ${checked.length}`,
  );
});

test("--concurrency runs cases at once, keeps each case's lines together and the summary in order", () => {
  const pluginsRoot = createTempPluginsRoot();
  const names = ["c-one", "c-two", "c-three"];
  for (const name of names) {
    writeSyntheticCase(pluginsRoot, "demo", "grp", name, {
      caseYaml: `schema_version: "2"\nname: ${name}\n`,
      promptMd:
        "---\nmax_turns: 5\ntimeout_seconds: 60\ncapabilities: [read]\n---\n\nDo work.\n",
      graders: {
        "ok.md":
          "---\ntype: regex\ntarget: last_message\npattern: '^ok$'\n---\n",
      },
    });
  }
  const runTmp = makeTempDir("mo-cases-conc.");
  const r = runEval(
    [
      "--plugin",
      "demo",
      ...names.flatMap((n) => ["--case", n]),
      "--concurrency",
      "3",
    ],
    { TMPDIR: runTmp, MO_EVAL_PLUGINS_DIR: pluginsRoot },
  );
  assert.equal(r.code, 0, r.out);
  // Every line a case prints sits in one unbroken block.
  const tags = r.stdout.split("\n").map((l) => /^\[(c-[a-z]+)\]/.exec(l)?.[1])
    .filter((t): t is string => t !== undefined);
  const blocks = tags.filter((t, i) => t !== tags[i - 1]);
  assert.deepEqual([...blocks].sort(), [...names].sort(), r.out);
  const results = /Results: (.+)/.exec(r.stdout)?.[1];
  assert.ok(results, r.out);
  const aggregate = JSON.parse(readFileSync(results!.trim(), "utf8"));
  assert.deepEqual(
    aggregate.cases.map((c: { name: string }) => c.name),
    discoverCases(join(pluginsRoot, "demo")).map((d) =>
      loadCase(d, join(pluginsRoot, "demo", "evals")).name
    ).filter((n) => names.includes(n)),
  );
});

test("eachAtMost never runs more than its limit at once, and runs every item", async () => {
  let active = 0;
  let most = 0;
  const seen: number[] = [];
  await eachAtMost([0, 1, 2, 3, 4, 5, 6], 3, async (n) => {
    active++;
    most = Math.max(most, active);
    await new Promise((r) => setTimeout(r, 10 + (n % 3) * 5));
    seen.push(n);
    active--;
  });
  assert.equal(most, 3);
  assert.deepEqual(seen.sort(), [0, 1, 2, 3, 4, 5, 6]);
});

test("--concurrency refuses a value that is not a positive integer", () => {
  const r = runEval(["--plugin", "demo", "--concurrency", "0"]);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /--concurrency must be a positive integer, got '0'/);
});
