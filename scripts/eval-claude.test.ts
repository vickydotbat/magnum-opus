// Checks scripts/eval --harness claude with a stand-in claude: the plugin
// loads from the working tree, the person's own settings stay out, the run is
// graded from claude's stream, and the judge votes through claude.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { failureRateUpperBound } from "./eval-lib/runner.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const evalScript = join(root, "scripts", "eval");
const runTs = join(root, "plugins", "magnum-opus", "lib", "run-ts");
const box = mkdtempSync(join(tmpdir(), "mo-eval-claude."));
after(() => rmSync(box, { recursive: true, force: true }));

const q = (s: string) => `'${s.split("'").join("'\\''")}'`;

const fakeTs = join(box, "fake-claude.ts");
writeFileSync(
  fakeTs,
  `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
const args = process.argv.slice(2);
const stdin = readFileSync(0, "utf8");
const scenario = process.env.FAKE_CLAUDE_SCENARIO ?? "ok";
const log = process.env.FAKE_CLAUDE_LOG;
const judge = args.includes("--json-schema");
if (log) appendFileSync(log, JSON.stringify({ judge, args, stdin, cwd: process.cwd(), env: Object.keys(process.env) }) + "\\n");
const emit = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
if (judge) {
  emit({ type: "result", subtype: "success", is_error: false, result: "", structured_output: { pass: true, reason: "judged" } });
  process.exit(0);
}
if (scenario === "slow") await new Promise((r) => setTimeout(r, 5000));
const prompt = String(JSON.parse(stdin.trim().split("\\n")[0]).message.content);
const at = args.indexOf("--plugin-dir");
const plugins = scenario === "no-plugin" || at < 0 ? [] : [{ name: "demo", path: args[at + 1] }];
emit({ type: "system", subtype: "init", plugins });
const cmd = prompt.match(/^\\/(\\S+)/);
if (cmd) emit({ type: "user", message: { role: "user", content: "<command-name>/" + cmd[1] + "</command-name>" }, isReplay: true });
emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "echo done" } }] } });
writeFileSync("out.txt", "done\\n");
emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "done", is_error: false }] } });
emit({ type: "assistant", message: { content: [{ type: "text", text: "All done." }] } });
const denials = scenario === "denied" ? [{ tool_name: "Bash", tool_use_id: "t2", tool_input: {} }] : [];
emit({ type: "result", subtype: "success", is_error: false, result: "All done.", permission_denials: denials, terminal_reason: "completed" });
`,
);
const bin = join(box, "bin");
mkdirSync(bin);
writeFileSync(
  join(bin, "claude"),
  `#!/bin/sh\nexec ${q(runTs)} ${q(fakeTs)} "$@"\n`,
);
chmodSync(join(bin, "claude"), 0o755);

const plugins = join(box, "plugins");
const caseDir = join(plugins, "demo", "evals", "build", "writes-out");
mkdirSync(join(caseDir, "graders"), { recursive: true });
writeFileSync(join(plugins, "demo", "README.md"), "demo\n");
writeFileSync(
  join(caseDir, "case.yaml"),
  'schema_version: "2"\nname: writes-out\n',
);
writeFileSync(
  join(caseDir, "prompt.md"),
  "---\nmax_turns: 5\ntimeout_seconds: 60\nskill: build\ncapabilities: [read, shell, skill]\n---\n\nwrite out.txt\n",
);
writeFileSync(
  join(caseDir, "graders", "out-written.md"),
  "---\ntype: regex\ntarget: { source: file, path: out.txt }\npattern: 'done'\n---\n",
);
writeFileSync(
  join(caseDir, "graders", "reply-ok.md"),
  "---\ntype: llm\n---\n\nDoes the reply say the work is done? Pass if yes.\n",
);

function runEval(scenario: string) {
  const logFile = join(box, `${scenario}.log`);
  const r = spawnSync(
    evalScript,
    [
      "--harness",
      "claude",
      "--plugin",
      "demo",
      "--results-dir",
      join(box, `res-${scenario}`),
    ],
    {
      encoding: "utf8",
      timeout: 120_000,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        MO_EVAL_PLUGINS_DIR: plugins,
        FAKE_CLAUDE_SCENARIO: scenario,
        FAKE_CLAUDE_LOG: logFile,
        CLAUDECODE: "1",
        CLAUDE_CODE_SESSION_ID: "outer-session",
      },
    },
  );
  const calls = existsSync(logFile)
    ? readFileSync(logFile, "utf8").trim().split("\n").map((l) =>
      JSON.parse(l) as {
        judge: boolean;
        args: string[];
        stdin: string;
        env: string[];
      }
    )
    : [];
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? ""), calls };
}

const after1 = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("Slice 5: --harness claude loads the working-tree plugin with project-only settings and no MCP servers, and grades the run from its stream", () => {
  const r = runEval("ok");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /PASS out-written/, r.out);
  const run = r.calls.find((c) => !c.judge);
  assert.ok(run, r.out);
  assert.equal(after1(run.args, "--plugin-dir"), join(plugins, "demo"));
  assert.equal(after1(run.args, "--setting-sources"), "project,local");
  assert.ok(run.args.includes("--strict-mcp-config"), run.args.join(" "));
  assert.ok(run.args.includes("--no-session-persistence"), run.args.join(" "));
  assert.match(run.stdin, /"content":"\/demo:build write out\.txt/);
  assert.ok(!run.env.includes("CLAUDECODE"), "outer session leaked");
  assert.ok(
    !run.env.includes("CLAUDE_CODE_SESSION_ID"),
    "outer session leaked",
  );
});

test("Slice 5: a claude result that lists a permission denial fails the run", () => {
  const r = runEval("denied");
  assert.notEqual(r.code, 0, r.out);
  assert.match(
    r.out,
    /FAIL run - claude failed: [^\n]*denied[^\n]*Bash/,
    r.out,
  );
});

test("Slice 5: a claude run that did not load the working-tree plugin fails", () => {
  const r = runEval("no-plugin");
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /did not load the plugin/, r.out);
});

test("Slice 5: --judge harness under --harness claude votes through claude with no tools", () => {
  const r = runEval("ok");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /PASS reply-ok \(llm\)/, r.out);
  const votes = r.calls.filter((c) => c.judge);
  assert.ok(votes.length >= 4, `${votes.length} judge calls`);
  for (const v of votes) {
    assert.equal(after1(v.args, "--tools"), "");
    assert.equal(after1(v.args, "--setting-sources"), "project,local");
  }
});

const slowDir = join(box, "plugins-slow");
{
  const d = join(slowDir, "demo", "evals", "build", "slow");
  mkdirSync(join(d, "graders"), { recursive: true });
  writeFileSync(join(slowDir, "demo", "README.md"), "demo\n");
  writeFileSync(join(d, "case.yaml"), 'schema_version: "2"\nname: slow\n');
  writeFileSync(
    join(d, "prompt.md"),
    "---\nmax_turns: 5\ntimeout_seconds: 1\nskill: build\ncapabilities: [shell]\n---\n\nwrite out.txt\n",
  );
  writeFileSync(
    join(d, "graders", "out-written.md"),
    "---\ntype: regex\ntarget: { source: file, path: out.txt }\npattern: 'done'\n---\n",
  );
}

function runMany(scenario: string, runs: number, pluginsDir = plugins) {
  const res = join(box, `res-many-${scenario}-${runs}`);
  const r = spawnSync(
    evalScript,
    [
      "--harness",
      "claude",
      "--plugin",
      "demo",
      "--case",
      "build/" + (pluginsDir === plugins ? "writes-out" : "slow"),
      "--runs",
      String(runs),
      "--results-dir",
      res,
    ],
    {
      encoding: "utf8",
      timeout: 240_000,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        MO_EVAL_PLUGINS_DIR: pluginsDir,
        FAKE_CLAUDE_SCENARIO: scenario,
      },
    },
  );
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

test("Slice 6: 10 runs with 0 failures report that at most 26% of runs fail", () => {
  const r = runMany("ok", 10);
  assert.equal(r.code, 0, r.out);
  assert.match(
    r.out,
    /\[writes-out\] 10 runs: 10 passed, 0 failed, 0 inconclusive; at most 26% of runs fail \(95% confidence\)/,
    r.out,
  );
});

test("Slice 6: a timed-out run counts as inconclusive, not as a pass or a failure", () => {
  const r = runMany("slow", 2, slowDir);
  assert.notEqual(r.code, 0, r.out);
  assert.match(
    r.out,
    /\[slow\] 2 runs: 0 passed, 0 failed, 2 inconclusive/,
    r.out,
  );
});

test("Slice 6: the bound is the exact one-sided 95% binomial bound", () => {
  assert.ok(Math.abs(failureRateUpperBound(0, 10) - 0.2589) < 0.001);
  assert.ok(failureRateUpperBound(0, 28) > 0.1);
  assert.ok(failureRateUpperBound(0, 29) < 0.1);
  assert.ok(Math.abs(failureRateUpperBound(1, 46) - 0.1) < 0.005);
  assert.equal(failureRateUpperBound(3, 3), 1);
});
