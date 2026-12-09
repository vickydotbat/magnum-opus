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
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { claudeAdapter, parseClaudeStream } from "./eval-lib/claude-adapter.ts";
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

function runEval(scenario: string, extra: string[] = []) {
  const key = [scenario, ...extra].join("").replace(/[^\w.-]/g, "_");
  const logFile = join(box, `${key}.log`);
  const r = spawnSync(
    evalScript,
    [
      "--harness",
      "claude",
      "--plugin",
      "demo",
      "--results-dir",
      join(box, `res-${key}`),
      ...extra,
    ],
    {
      encoding: "utf8",
      timeout: 120_000,
      env: {
        ...process.env,
        MO_EVAL_JUDGE_CMD: "",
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
  assert.equal(after1(run.args, "--max-turns"), "5");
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

test("Claude judge: omitting or emptying --judge-model votes on haiku, the case run takes no --model, and --judge-model overrides it", () => {
  for (const extra of [[], ["--judge-model="]]) {
    const r = runEval("ok", extra);
    assert.equal(r.code, 0, r.out);
    const votes = r.calls.filter((c) => c.judge);
    assert.ok(votes.length >= 3, `${votes.length} judge calls`);
    for (const v of votes) assert.equal(after1(v.args, "--model"), "haiku");
    const run = r.calls.find((c) => !c.judge);
    assert.ok(run, r.out);
    assert.equal(run.args.includes("--model"), false, run.args.join(" "));
  }
  const r = runEval("ok", ["--judge-model", "sonnet"]);
  assert.equal(r.code, 0, r.out);
  const votes = r.calls.filter((c) => c.judge);
  assert.ok(votes.length >= 3, `${votes.length} judge calls`);
  for (const v of votes) assert.equal(after1(v.args, "--model"), "sonnet");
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
        MO_EVAL_JUDGE_CMD: "",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        MO_EVAL_PLUGINS_DIR: pluginsDir,
        FAKE_CLAUDE_SCENARIO: scenario,
      },
    },
  );
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

test("Slice 6: 10 runs with 0 failures report that at most 26% of runs fail", () => {
  const resDir = join(box, "res-10-outcomes");
  const r = spawnSync(
    evalScript,
    [
      "--harness",
      "claude",
      "--plugin",
      "demo",
      "--case",
      "build/writes-out",
      "--runs",
      "10",
      "--results-dir",
      resDir,
    ],
    {
      encoding: "utf8",
      timeout: 240_000,
      env: {
        ...process.env,
        MO_EVAL_JUDGE_CMD: "",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        MO_EVAL_PLUGINS_DIR: plugins,
        FAKE_CLAUDE_SCENARIO: "ok",
      },
    },
  );
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  assert.equal(r.status, 0, out);
  assert.match(
    out,
    /\[writes-out\] 10 runs: 10 passed, 0 failed, 0 inconclusive; at most 26% of runs fail \(95% confidence\)/,
    out,
  );
  const stamp = readdirSync(resDir)[0];
  assert.ok(stamp);
  const agg = JSON.parse(
    readFileSync(join(resDir, stamp, "aggregate-result.json"), "utf8"),
  ) as {
    cases: Array<{
      outcomes?: {
        passed: number;
        failed: number;
        inconclusive: number;
        failure_rate_upper_95: number;
      };
    }>;
  };
  assert.equal(agg.cases[0]?.outcomes?.passed, 10);
  assert.equal(agg.cases[0]?.outcomes?.failed, 0);
  assert.equal(agg.cases[0]?.outcomes?.inconclusive, 0);
  assert.ok((agg.cases[0]?.outcomes?.failure_rate_upper_95 ?? 1) < 0.27);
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

test("review fixes: relative MO_EVAL_PLUGINS_DIR verifies plugin load, disallowed denials pass, and bare skill activates", () => {
  const relPlugins = relative(root, plugins);
  const resDir = join(box, "res-rel");
  const r = spawnSync(
    evalScript,
    [
      "--harness",
      "claude",
      "--plugin",
      "demo",
      "--case",
      "build/writes-out",
      "--results-dir",
      resDir,
    ],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 120_000,
      env: {
        ...process.env,
        MO_EVAL_JUDGE_CMD: "",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        MO_EVAL_PLUGINS_DIR: relPlugins,
        FAKE_CLAUDE_SCENARIO: "ok",
      },
    },
  );
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  assert.ok(existsSync(realpathSync(plugins)));

  const stream = [
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
      permission_denials: [{ tool_name: "Agent" }],
    }),
  ].join("\n");
  const parsed = parseClaudeStream(stream, new Set(["Read", "Bash"]));
  assert.equal(parsed.status, "SUCCESS");

  assert.equal(
    claudeAdapter.wasSkillActivated(
      {
        exitCode: 0,
        signal: null,
        timedOut: false,
        status: "SUCCESS",
        lastMessage: "",
        expandedSkills: ["build"],
        executedTools: [],
        stdout: "",
        stderr: "",
        durationMs: 1,
      },
      "demo",
      "build",
    ),
    true,
  );
});

test("review fixes: --ablation plugin passes --disable-slash-commands on baseline and skips plugin arm on baseline startupFailure", () => {
  const resDir = join(box, "res-ablation-ok");
  const logFile = join(box, "ablation-ok.log");
  const rOk = spawnSync(
    evalScript,
    [
      "--harness",
      "claude",
      "--plugin",
      "demo",
      "--case",
      "build/writes-out",
      "--ablation",
      "plugin",
      "--results-dir",
      resDir,
    ],
    {
      encoding: "utf8",
      timeout: 120_000,
      env: {
        ...process.env,
        MO_EVAL_JUDGE_CMD: "",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        MO_EVAL_PLUGINS_DIR: plugins,
        FAKE_CLAUDE_SCENARIO: "ok",
        FAKE_CLAUDE_LOG: logFile,
      },
    },
  );
  const outOk = (rOk.stdout ?? "") + (rOk.stderr ?? "");
  assert.equal(rOk.status, 0, outOk);
  const calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) =>
    JSON.parse(l) as { judge: boolean; args: string[] }
  );
  const baseline = calls.find((c) =>
    !c.judge && !c.args.includes("--plugin-dir")
  );
  assert.ok(baseline?.args.includes("--disable-slash-commands"), outOk);

  const brokenBin = join(box, "broken-bin");
  mkdirSync(brokenBin, { recursive: true });
  const brokenLog = join(box, "broken.log");
  writeFileSync(
    join(brokenBin, "claude"),
    `#!/bin/sh\necho "$*" >> '${brokenLog}'\necho 'boom' >&2\nexit 1\n`,
  );
  chmodSync(join(brokenBin, "claude"), 0o755);
  const resBroken = join(box, "res-ablation-abort");
  const rAbort = spawnSync(
    evalScript,
    [
      "--harness",
      "claude",
      "--plugin",
      "demo",
      "--case",
      "build/writes-out",
      "--ablation",
      "plugin",
      "--judge",
      "cmd",
      "--judge-cmd",
      'echo \'{"pass":true,"reason":"ok"}\'',
      "--results-dir",
      resBroken,
    ],
    {
      encoding: "utf8",
      timeout: 120_000,
      env: {
        ...process.env,
        MO_EVAL_JUDGE_CMD: "",
        PATH: `${brokenBin}:${process.env.PATH ?? ""}`,
        MO_EVAL_PLUGINS_DIR: plugins,
      },
    },
  );
  const outAbort = (rAbort.stdout ?? "") + (rAbort.stderr ?? "");
  assert.notEqual(rAbort.status, 0, outAbort);
  assert.equal(
    readFileSync(brokenLog, "utf8").trim().split("\n").length,
    1,
    `plugin arm should not run after baseline startupFailure:\n${outAbort}`,
  );
});

// A plugin's hook that refuses a tool call steers the agent, as the plugin
// means to; only a denial with no hook behind it is a sandbox fault.
test("a hook's refusal is the plugin's steer, not a denied tool", () => {
  const refused = (id: string, source: string) =>
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: id,
          is_error: true,
          content: "refused",
        }],
      },
      tool_result_meta: [{
        id,
        permission_decision: { decision: "reject", source },
      }],
    });
  const end = (ids: string[]) =>
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
      permission_denials: ids.map((id) => ({
        tool_name: "Bash",
        tool_use_id: id,
        tool_input: { command: "x" },
      })),
    });
  const allowed = new Set(["Bash"]);
  assert.equal(
    parseClaudeStream([refused("h", "hook"), end(["h"])].join("\n"), allowed)
      .status,
    "SUCCESS",
  );
  assert.equal(
    parseClaudeStream(
      [refused("h", "hook"), refused("p", "rule"), end(["h", "p"])].join("\n"),
      allowed,
    ).status,
    "ERROR",
  );
});
