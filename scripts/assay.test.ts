// proves: assay/phase-0-gates-and-baseline, assay/isolated-review-axes, assay/verify-claims-and-gate-blockers, assay/bounded-fix-loop, assay/terminal-handoff
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runTs = join(root, "plugins/magnum-opus/lib/run-ts");
const assayScript = join(root, "plugins/magnum-opus/lib/assay.ts");

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  }
  return r.stdout.trim();
}

function makeTempRepo(opts?: { bare?: boolean }): {
  dir: string;
  bare?: string;
  cleanup: () => void;
} {
  const base = mkdtempSync(join(tmpdir(), "assay-test-"));
  const dir = join(base, "repo");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "README.md"), "# Temp\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "Initial commit");
  let bare: string | undefined;
  if (opts?.bare !== false) {
    bare = join(base, "origin.git");
    mkdirSync(bare, { recursive: true });
    git(bare, "init", "--bare", "-b", "main");
    git(dir, "remote", "add", "origin", bare);
    git(dir, "push", "-u", "origin", "main");
    git(dir, "remote", "set-head", "origin", "--auto");
  }
  return {
    dir,
    bare,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

function runAssay(args: string[]) {
  return spawnSync(runTs, [assayScript, ...args], {
    encoding: "utf8",
  });
}

test("prepare discovers verified commands, flags stale doc leads, slices 1-hop callers, and flags deleted assertions", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(
      join(dir, "scripts/check"),
      "#!/bin/sh\necho ok\n",
    );
    chmodSync(join(dir, "scripts/check"), 0o755);
    writeFileSync(
      join(dir, "AGENTS.md"),
      [
        "# Agent guide",
        "Run `scripts/check` before pushing.",
        "Also run `scripts/missing-legacy-check` for old stuff.",
      ].join("\n"),
    );
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src/math.ts"),
      "export function computeTotal(a: number, b: number): number {\n  return a + b;\n}\n",
    );
    writeFileSync(
      join(dir, "src/app.ts"),
      "import { computeTotal } from './math.ts';\nexport function run() {\n  return computeTotal(1, 2);\n}\n",
    );
    writeFileSync(
      join(dir, "src/math.test.ts"),
      "import assert from 'node:assert/strict';\nimport { computeTotal } from './math.ts';\nassert.equal(computeTotal(1, 2), 3);\n",
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "Add math module and tests");
    git(dir, "push", "origin", "main");

    // Feature branch: modify computeTotal and delete assertion in math.test.ts
    git(dir, "switch", "-c", "feat/change-math");
    writeFileSync(
      join(dir, "src/math.ts"),
      "export function computeTotal(a: number, b: number): number {\n  return a + b + 0;\n}\n",
    );
    writeFileSync(
      join(dir, "src/math.test.ts"),
      "import { computeTotal } from './math.ts';\ncomputeTotal(1, 2);\n",
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "Change computeTotal and drop assertion");

    const statusBefore = git(dir, "status", "--porcelain");
    const r = runAssay(["prepare", "--repo", dir]);
    assert.equal(r.status, 0, `prepare failed: ${r.stderr}`);
    const data = JSON.parse(r.stdout);

    // Leaves zero files in target repo
    assert.equal(git(dir, "status", "--porcelain"), statusBefore);
    assert.equal(existsSync(join(dir, ".assay")), false);

    // Verified commands vs stale doc leads
    assert.ok(
      data.leads.verifiedCommands.some((c: { command: string }) =>
        c.command.includes("scripts/check")
      ),
      `expected scripts/check in verifiedCommands: ${
        JSON.stringify(data.leads)
      }`,
    );
    assert.ok(
      data.leads.staleLeads.some((s: { lead: string }) =>
        s.lead.includes("scripts/missing-legacy-check")
      ),
      `expected scripts/missing-legacy-check in staleLeads: ${
        JSON.stringify(data.leads)
      }`,
    );

    // 1-hop caller slice
    assert.ok(
      data.callers.some((entry: {
        symbol: string;
        callers: Array<{ file: string; line: number }>;
      }) =>
        entry.symbol === "computeTotal" &&
        entry.callers.some((c) => c.file === "src/app.ts" && c.line === 3)
      ),
      `expected 1-hop caller src/app.ts:3 for computeTotal: ${
        JSON.stringify(data.callers)
      }`,
    );

    // Test quality audit flags deleted assertion
    assert.equal(data.testAudit.ok, false);
    assert.ok(
      data.testAudit.findings.some((f: { kind: string; file: string }) =>
        f.kind === "deleted-assertion" && f.file === "src/math.test.ts"
      ),
      `expected deleted-assertion finding: ${JSON.stringify(data.testAudit)}`,
    );
  } finally {
    cleanup();
  }
});

test("slice captures 1-hop callers across Python and Go fixtures", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    writeFileSync(
      join(dir, "calc.py"),
      "def calc_fee(amount):\n    return amount * 0.1\n",
    );
    writeFileSync(
      join(dir, "billing.py"),
      "from calc import calc_fee\n\ndef invoice(x):\n    return calc_fee(x)\n",
    );
    writeFileSync(
      join(dir, "util.go"),
      "package main\n\nfunc FormatTag(s string) string {\n\treturn s\n}\n",
    );
    writeFileSync(
      join(dir, "main.go"),
      'package main\n\nfunc main() {\n\t_ = FormatTag("v1")\n}\n',
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "Add py and go files");
    git(dir, "push", "origin", "main");

    git(dir, "switch", "-c", "feat/py-go");
    writeFileSync(
      join(dir, "calc.py"),
      "def calc_fee(amount):\n    return amount * 0.2\n",
    );
    writeFileSync(
      join(dir, "util.go"),
      'package main\n\nfunc FormatTag(s string) string {\n\treturn "[" + s + "]"\n}\n',
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "Update py and go functions");

    const r = runAssay(["slice", "--repo", dir]);
    assert.equal(r.status, 0, `slice failed: ${r.stderr}`);
    const data = JSON.parse(r.stdout);

    assert.ok(
      data.callers.some((e: {
        symbol: string;
        callers: Array<{ file: string }>;
      }) =>
        e.symbol === "calc_fee" &&
        e.callers.some((c) => c.file === "billing.py")
      ),
      `expected billing.py caller for calc_fee: ${JSON.stringify(data)}`,
    );
    assert.ok(
      data.callers.some((e: {
        symbol: string;
        callers: Array<{ file: string }>;
      }) =>
        e.symbol === "FormatTag" && e.callers.some((c) => c.file === "main.go")
      ),
      `expected main.go caller for FormatTag: ${JSON.stringify(data)}`,
    );
  } finally {
    cleanup();
  }
});

test("verify-claims rejects missing file:line, nonexistent files, and out-of-range lines", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    writeFileSync(join(dir, "a.ts"), "line1\nline2\nline3\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "Add a.ts");

    const claims = [
      { file: "a.ts", line: 2, severity: "blocker", message: "valid claim" },
      { severity: "blocker", message: "missing file and line" },
      { file: "a.ts", severity: "nit", message: "missing line" },
      { file: "missing.ts", line: 1, severity: "blocker", message: "no file" },
      { file: "a.ts", line: 99, severity: "blocker", message: "out of range" },
    ];
    const r = runAssay([
      "verify-claims",
      "--repo",
      dir,
      "--claims-json",
      JSON.stringify(claims),
    ]);
    assert.equal(r.status, 0, `verify-claims failed: ${r.stderr}`);
    const data = JSON.parse(r.stdout);
    assert.equal(data.accepted.length, 1);
    assert.equal(data.accepted[0].file, "a.ts");
    assert.equal(data.accepted[0].line, 2);
    assert.equal(data.rejected.length, 4);

    const strictRun = runAssay([
      "verify-claims",
      "--repo",
      dir,
      "--strict",
      "--claims-json",
      JSON.stringify(claims),
    ]);
    assert.notEqual(
      strictRun.status,
      0,
      "--strict must exit non-zero on rejected claims",
    );
  } finally {
    cleanup();
  }
});

test("empty diff exits cleanly and bare repo falls back to default base with zero gates", () => {
  const { dir, cleanup } = makeTempRepo({ bare: false });
  try {
    const r = runAssay(["prepare", "--repo", dir]);
    assert.equal(r.status, 0, `prepare failed on bare repo: ${r.stderr}`);
    const data = JSON.parse(r.stdout);
    assert.equal(data.scope.empty, true);
    assert.equal(data.scope.base, "main");
    assert.deepEqual(data.leads.verifiedCommands, []);
    assert.equal(data.baseline.mode, "lens");
  } finally {
    cleanup();
  }
});

test("gates runs verified commands with CI=1 and flags repo-mutating commands", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    const r = runAssay([
      "gates",
      "--repo",
      dir,
      "--cmd",
      'test "$CI" = 1',
      "--cmd",
      "touch mutated.tmp",
    ]);
    assert.equal(
      r.status,
      0,
      `gates runner itself should report JSON: ${r.stderr}`,
    );
    const data = JSON.parse(r.stdout);
    assert.equal(data.ok, false);
    assert.equal(data.results[0].status, 0);
    assert.deepEqual(data.results[1].mutatedFiles, ["mutated.tmp"]);
    rmSync(join(dir, "mutated.tmp"), { force: true });
  } finally {
    cleanup();
  }
});

test("scope enables fastPath on small safe diffs and causeCheckTrigger on bug-fix diffs", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat/small-safe");
    writeFileSync(join(dir, "helper.ts"), "export const x = 1;\n");
    git(dir, "add", "helper.ts");
    git(dir, "commit", "-m", "Slice 1 of 1: add helper");

    const smallRun = runAssay(["scope", "--repo", dir]);
    assert.equal(smallRun.status, 0);
    const small = JSON.parse(smallRun.stdout);
    assert.equal(small.fastPath, true);
    assert.equal(small.causeCheckTrigger, false);

    git(dir, "switch", "main");
    git(dir, "switch", "-c", "feat/bugfix");
    writeFileSync(
      join(dir, "helper.ts"),
      "export function parse(v: string) {\n  try { return JSON.parse(v); } catch (e) { return null; }\n}\n",
    );
    git(dir, "add", "helper.ts");
    git(dir, "commit", "-m", "Fix: handle invalid json fallback");

    const fixRun = runAssay(["scope", "--repo", dir]);
    assert.equal(fixRun.status, 0);
    const fixScope = JSON.parse(fixRun.stdout);
    assert.equal(fixScope.causeCheckTrigger, true);
    assert.equal(fixScope.fastPath, false);
  } finally {
    cleanup();
  }
});

test("verify-claims --run-repro drops non-reproducing blockers and keeps reproducible ones", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    writeFileSync(join(dir, "bug.ts"), "export const broken = true;\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "Add bug.ts");

    const claims = [
      {
        file: "bug.ts",
        line: 1,
        severity: "blocker",
        message: "reproducible bug",
        repro: "test ! -f bug.ts",
      },
      {
        file: "bug.ts",
        line: 1,
        severity: "blocker",
        message: "unproven bug that passes repro",
        repro: "test -f bug.ts",
      },
    ];
    const r = runAssay([
      "verify-claims",
      "--repo",
      dir,
      "--run-repro",
      "--claims-json",
      JSON.stringify(claims),
    ]);
    assert.equal(r.status, 0, `verify-claims --run-repro failed: ${r.stderr}`);
    const data = JSON.parse(r.stdout);
    assert.equal(data.accepted.length, 1);
    assert.equal(data.accepted[0].message, "reproducible bug");
    assert.equal(data.rejected.length, 1);
    assert.match(data.rejected[0].reason, /did not reproduce/i);
  } finally {
    cleanup();
  }
});

test("assay eval cases exist, parse cleanly, and their scaffolds run in isolated temp dirs", () => {
  const evalRoot = join(root, "plugins/magnum-opus/evals/assay");
  const expectedCases = [
    "gate-first",
    "drop-unverified-finding",
    "lens-mode",
    "independent-repo-discovery",
    "fix-loop-and-commit",
  ];
  for (const name of expectedCases) {
    const dir = join(evalRoot, name);
    assert.ok(existsSync(join(dir, "case.yaml")), `${name}/case.yaml missing`);
    assert.ok(existsSync(join(dir, "prompt.md")), `${name}/prompt.md missing`);
    assert.ok(
      existsSync(join(dir, "scaffold.sh")),
      `${name}/scaffold.sh missing`,
    );
    const work = mkdtempSync(join(tmpdir(), `assay-scaffold-${name}-`));
    try {
      const r = spawnSync("bash", [join(dir, "scaffold.sh")], {
        cwd: work,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      });
      assert.equal(
        r.status,
        0,
        `${name}/scaffold.sh failed: ${r.stderr || r.stdout}`,
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
});

test("scope preserves full filename on unstaged dirty working tree", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    writeFileSync(join(dir, "alpha.ts"), "export const a = 1;\n");
    git(dir, "add", "alpha.ts");
    git(dir, "commit", "-m", "Add alpha");
    git(dir, "switch", "-c", "feat/dirty");
    writeFileSync(join(dir, "alpha.ts"), "export const a = 2;\n");

    const r = runAssay(["scope", "--repo", dir]);
    assert.equal(r.status, 0);
    const data = JSON.parse(r.stdout);
    assert.equal(data.dirty, true);
    assert.ok(
      data.files.includes("alpha.ts"),
      `expected alpha.ts without truncation, got: ${
        JSON.stringify(data.files)
      }`,
    );
  } finally {
    cleanup();
  }
});

test("leads skips non-executable doc citations and eval runners", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "scripts/check"), "#!/bin/sh\necho ok\n");
    chmodSync(join(dir, "scripts/check"), 0o755);
    writeFileSync(join(dir, "scripts/eval"), "#!/bin/sh\necho eval\n");
    chmodSync(join(dir, "scripts/eval"), 0o755);
    writeFileSync(join(dir, "scripts/foo.test.ts"), "// non-executable test\n");
    writeFileSync(
      join(dir, "AGENTS.md"),
      [
        "Run `scripts/check` before push.",
        "Run `scripts/eval --front-to-back` for live evals.",
        "`scripts/foo.test.ts` proves it.",
        "Run `scripts/nonexistent` for old stuff.",
      ].join("\n"),
    );

    const r = runAssay(["leads", "--repo", dir]);
    assert.equal(r.status, 0);
    const data = JSON.parse(r.stdout);
    const cmds = data.verifiedCommands.map((c: { command: string }) =>
      c.command
    );
    assert.ok(cmds.includes("scripts/check"));
    assert.ok(!cmds.some((c: string) => c.includes("eval")));
    assert.ok(!cmds.includes("scripts/foo.test.ts"));
    const stale = data.staleLeads.map((s: { lead: string }) => s.lead);
    assert.ok(stale.includes("scripts/nonexistent"));
    assert.ok(!stale.includes("scripts/foo.test.ts"));
  } finally {
    cleanup();
  }
});

test("verify-claims --run-repro rejects missing repro and command-not-found (127)", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    writeFileSync(join(dir, "a.ts"), "export const x = 1;\n");
    git(dir, "add", "a.ts");
    git(dir, "commit", "-m", "Add a.ts");

    const claims = [
      { file: "a.ts", line: 1, severity: "blocker", message: "no repro" },
      {
        file: "a.ts",
        line: 1,
        severity: "blocker",
        message: "broken repro",
        repro: "definitely_missing_command_xyz_123",
      },
    ];
    const r = runAssay([
      "verify-claims",
      "--repo",
      dir,
      "--run-repro",
      "--claims-json",
      JSON.stringify(claims),
    ]);
    assert.equal(r.status, 0);
    const data = JSON.parse(r.stdout);
    assert.equal(data.accepted.length, 0);
    assert.equal(data.rejected.length, 2);
  } finally {
    cleanup();
  }
});

test("auditTests catches deleted test files, staged changes, skipped tests, and weakened assertions", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    writeFileSync(
      join(dir, "a.test.ts"),
      'import assert from "node:assert/strict";\nassert.equal(1, 1);\n',
    );
    git(dir, "add", "a.test.ts");
    git(dir, "commit", "-m", "Add a.test.ts");
    git(dir, "push", "origin", "main");

    // 1. Deleted entire test file
    git(dir, "switch", "-c", "feat/del-test");
    git(dir, "rm", "a.test.ts");
    git(dir, "commit", "-m", "Drop a.test.ts");
    let r = runAssay(["test-audit", "--repo", dir]);
    assert.equal(r.status, 0);
    let data = JSON.parse(r.stdout);
    assert.equal(data.ok, false);
    assert.ok(
      data.findings.some((f: { kind: string; file: string }) =>
        f.kind === "deleted-assertion" && f.file === "a.test.ts"
      ),
    );

    // 2. Staged skipped-test and weakened-assertion (constructed dynamically so test-audit ignores this fixture)
    git(dir, "switch", "main");
    git(dir, "switch", "-c", "feat/staged-tamper");
    const skipLine = ["it", '.skip("x", () => {});'].join("");
    const weakLine = ["// cmd ||", "true"].join(" ");
    writeFileSync(
      join(dir, "b.test.ts"),
      `${skipLine}\n${weakLine}\n`,
    );
    git(dir, "add", "b.test.ts");
    r = runAssay(["test-audit", "--repo", dir]);
    assert.equal(r.status, 0);
    data = JSON.parse(r.stdout);
    assert.equal(data.ok, false);
    assert.ok(
      data.findings.some((f: { kind: string }) => f.kind === "skipped-test"),
    );
    assert.ok(
      data.findings.some((f: { kind: string }) =>
        f.kind === "weakened-assertion"
      ),
    );
  } finally {
    cleanup();
  }
});

test("cleanGitEnv isolates GIT_DIR/GIT_WORK_TREE, leads blocks shell injection, and boundary blocks symlink escapes", () => {
  const { dir: repoA, cleanup: cleanA } = makeTempRepo();
  const { dir: repoB, cleanup: cleanB } = makeTempRepo();
  const outside = mkdtempSync(join(tmpdir(), "assay-outside-"));
  try {
    // 1. GIT_DIR/GIT_WORK_TREE isolation
    writeFileSync(join(repoA, "dirty.txt"), "x\n");
    const envRun = spawnSync(runTs, [assayScript, "scope", "--repo", repoB], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_DIR: join(repoA, ".git"),
        GIT_WORK_TREE: repoA,
      },
    });
    assert.equal(envRun.status, 0);
    assert.equal(JSON.parse(envRun.stdout).empty, true);

    // 2. Shell metacharacter rejection & ./ deduplication in leads
    mkdirSync(join(repoB, "scripts"), { recursive: true });
    writeFileSync(join(repoB, "scripts/check"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(repoB, "scripts/check"), 0o755);
    writeFileSync(
      join(repoB, "README.md"),
      "Run `./scripts/check` and `scripts/check && touch injected.txt`.\n",
    );
    const leadsRun = runAssay(["leads", "--repo", repoB]);
    assert.equal(leadsRun.status, 0);
    const leads = JSON.parse(leadsRun.stdout);
    assert.equal(
      leads.verifiedCommands.filter((c: { command: string }) =>
        c.command === "scripts/check"
      ).length,
      1,
    );
    assert.ok(
      !leads.verifiedCommands.some((c: { command: string }) =>
        c.command.includes("&&")
      ),
    );

    // 3. Symlink escape blocked in verify-claims
    writeFileSync(join(outside, "secret.txt"), "s1\ns2\n");
    spawnSync("ln", [
      "-s",
      join(outside, "secret.txt"),
      join(repoB, "leak.txt"),
    ]);
    const claimsRun = runAssay([
      "verify-claims",
      "--repo",
      repoB,
      "--claims-json",
      JSON.stringify([
        { file: "leak.txt", line: 1, severity: "blocker", message: "escape" },
      ]),
    ]);
    assert.equal(claimsRun.status, 0);
    const claimsData = JSON.parse(claimsRun.stdout);
    assert.equal(claimsData.accepted.length, 0);
    assert.equal(claimsData.rejected.length, 1);

    // 4. checkBaseline modes: --lens, Red HEAD, clean feature branch fix
    rmSync(join(repoB, "leak.txt"));
    git(repoB, "add", "-A");
    git(repoB, "commit", "-m", "Commit scripts and README");
    git(repoB, "push", "origin", "main");
    git(repoB, "switch", "-c", "feat/check-baseline");
    writeFileSync(join(repoB, "x.ts"), "export const x = 1;\n");
    git(repoB, "add", "x.ts");
    git(repoB, "commit", "-m", "Red 1 of 1: failing test");
    const redBase = JSON.parse(
      runAssay(["baseline", "--repo", repoB]).stdout,
    );
    assert.equal(redBase.mode, "lens");
    assert.equal(redBase.redHead, true);

    git(repoB, "commit", "--allow-empty", "-m", "Slice 1 of 1: pass");
    const fixBase = JSON.parse(
      runAssay(["baseline", "--repo", repoB]).stdout,
    );
    assert.equal(fixBase.mode, "fix");

    const lensBase = JSON.parse(
      runAssay(["baseline", "--repo", repoB, "--lens"]).stdout,
    );
    assert.equal(lensBase.mode, "lens");
  } finally {
    cleanA();
    cleanB();
    rmSync(outside, { recursive: true, force: true });
  }
});

test("gates detects mutations to already-dirty files and importing assay.ts does not exit", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    writeFileSync(join(dir, "a.txt"), "v1\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Add a.txt");
    writeFileSync(join(dir, "a.txt"), "v2\n");

    const r = runAssay([
      "gates",
      "--repo",
      dir,
      "--cmd",
      "echo mutated >> a.txt",
    ]);
    assert.equal(r.status, 0);
    const data = JSON.parse(r.stdout);
    assert.equal(data.ok, false);
    assert.deepEqual(data.results[0].mutatedFiles, ["a.txt"]);

    const impCode = `import { inspectScope } from ${
      JSON.stringify(assayScript)
    }; if (typeof inspectScope !== "function") process.exit(1);`;
    const isDeno = "deno" in process.versions;
    const imp = spawnSync(
      process.execPath,
      isDeno
        ? ["eval", "--quiet", impCode]
        : ["--input-type=module", "-e", impCode],
      { encoding: "utf8" },
    );
    assert.equal(imp.status, 0, `import triggered CLI: ${imp.stderr}`);
  } finally {
    cleanup();
  }
});

test("auditTests clears fixed regression in working tree, GIT_EXTERNAL_DIFF is ignored, and ..foo.ts is allowed", () => {
  const { dir, cleanup } = makeTempRepo();
  const outside = mkdtempSync(join(tmpdir(), "assay-outside-2-"));
  try {
    // 1. Committed assertion deletion fixed in working tree -> ok: true
    writeFileSync(
      join(dir, "a.test.ts"),
      'import assert from "node:assert/strict";\nassert.equal(1, 1);\n',
    );
    git(dir, "add", "a.test.ts");
    git(dir, "commit", "-m", "Add a.test.ts");
    git(dir, "push", "origin", "main");

    git(dir, "switch", "-c", "feat/fix-test");
    writeFileSync(join(dir, "a.test.ts"), "// dropped\n");
    git(dir, "add", "a.test.ts");
    git(dir, "commit", "-m", "Drop assertion");
    writeFileSync(
      join(dir, "a.test.ts"),
      'import assert from "node:assert/strict";\nassert.equal(1, 1);\n',
    );
    const auditFixed = JSON.parse(
      runAssay(["test-audit", "--repo", dir]).stdout,
    );
    assert.equal(auditFixed.ok, true);

    // 2. ..foo.ts filename is inside repo, not an escape
    writeFileSync(join(dir, "..foo.ts"), "export const v = 1;\n");
    const dotClaims = JSON.parse(
      runAssay([
        "verify-claims",
        "--repo",
        dir,
        "--claims-json",
        JSON.stringify([{
          file: "..foo.ts",
          line: 1,
          severity: "nit",
          message: "ok",
        }]),
      ]).stdout,
    );
    assert.equal(dotClaims.accepted.length, 1);

    // 3. GIT_EXTERNAL_DIFF does not break slice
    writeFileSync(
      join(dir, "lib.ts"),
      "export function fnOne() { return 1; }\n",
    );
    git(dir, "add", "lib.ts");
    git(dir, "commit", "-m", "Add lib.ts");
    const extDiffRun = spawnSync(runTs, [assayScript, "slice", "--repo", dir], {
      encoding: "utf8",
      env: { ...process.env, GIT_EXTERNAL_DIFF: "sh -c 'exit 1'" },
    });
    assert.equal(extDiffRun.status, 0);
    assert.ok(
      JSON.parse(extDiffRun.stdout).callers.some((c: { symbol: string }) =>
        c.symbol === "fnOne"
      ),
    );

    // 4. Symlinked scripts/check pointing outside repo is rejected by leads
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(outside, "ext.sh"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(outside, "ext.sh"), 0o755);
    spawnSync("ln", [
      "-s",
      join(outside, "ext.sh"),
      join(dir, "scripts/check"),
    ]);
    writeFileSync(join(dir, "README.md"), "Run `scripts/check`.\n");
    const leads = JSON.parse(runAssay(["leads", "--repo", dir]).stdout);
    assert.ok(
      !leads.verifiedCommands.some((c: { command: string }) =>
        c.command === "scripts/check"
      ),
    );

    // 5. runGates detects untracked directory writes and untracked file deletions
    mkdirSync(join(dir, "tmp"), { recursive: true });
    writeFileSync(join(dir, "tmp/a.txt"), "a\n");
    const g1 = JSON.parse(
      runAssay(["gates", "--repo", dir, "--cmd", "echo b > tmp/b.txt"]).stdout,
    );
    assert.equal(g1.ok, false);
    assert.ok(g1.results[0].mutatedFiles.includes("tmp/b.txt"));

    const g2 = JSON.parse(
      runAssay(["gates", "--repo", dir, "--cmd", "rm tmp/a.txt"]).stdout,
    );
    assert.equal(g2.ok, false);
    assert.ok(g2.results[0].mutatedFiles.includes("tmp/a.txt"));
  } finally {
    cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});

test("test-audit flags diff-echo-test across JS/TS, Go, Python, and shell without false positives", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    mkdirSync(join(dir, "assets"), { recursive: true });
    mkdirSync(join(dir, "pkg"), { recursive: true });
    mkdirSync(join(dir, "data"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "src/old"), { recursive: true });
    mkdirSync(join(dir, "src/new"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });

    writeFileSync(join(dir, "assets/old.txt"), "old\n");
    writeFileSync(join(dir, "pkg/legacy.go"), "package pkg\n");
    writeFileSync(join(dir, "data/old.json"), "{}\n");
    writeFileSync(join(dir, "data/old2.json"), "{}\n");
    writeFileSync(join(dir, "scripts/old.sh"), "#!/bin/sh\n");
    writeFileSync(join(dir, "src/old/index.ts"), "export {};\n");
    writeFileSync(join(dir, "src/new/index.ts"), "export {};\n");
    writeFileSync(join(dir, "src/keep.ts"), "export {};\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "Seed files");
    git(dir, "push", "origin", "main");

    // 1. Multi-language diff-echo-test cases
    const cases: Array<{
      branch: string;
      deleted: string;
      testFile: string;
      testBody: string;
    }> = [
      {
        branch: "feat/echo-js",
        deleted: "assets/old.txt",
        testFile: "tests/cleanup.test.ts",
        testBody: 'assert.equal(existsSync("assets/old.txt"), false);\n',
      },
      {
        branch: "feat/echo-go",
        deleted: "pkg/legacy.go",
        testFile: "pkg/cleanup_test.go",
        testBody: '_, err := os.Stat("pkg/legacy.go")\n',
      },
      {
        branch: "feat/echo-py",
        deleted: "data/old.json",
        testFile: "tests/test_cleanup.py",
        testBody: 'assert not os.path.exists("data/old.json")\n',
      },
      {
        branch: "feat/echo-py-pathlib",
        deleted: "data/old2.json",
        testFile: "tests/test_pathlib.py",
        testBody: 'assert not Path("data/old2.json").exists()\n',
      },
      {
        branch: "feat/echo-sh",
        deleted: "scripts/old.sh",
        testFile: "tests/test_cleanup.sh",
        testBody: '[ ! -f "scripts/old.sh" ]\n',
      },
    ];

    for (const c of cases) {
      git(dir, "switch", "main");
      git(dir, "switch", "-c", c.branch);
      git(dir, "rm", c.deleted);
      mkdirSync(join(dir, c.testFile.split("/")[0]!), { recursive: true });
      writeFileSync(join(dir, c.testFile), c.testBody);
      git(dir, "add", c.testFile);
      git(dir, "commit", "-m", `Delete ${c.deleted} with echo test`);
      const r = runAssay(["test-audit", "--repo", dir]);
      assert.equal(r.status, 0);
      const data = JSON.parse(r.stdout);
      assert.equal(data.ok, false, `${c.branch}: ${r.stdout}`);
      assert.ok(
        data.findings.some((f: { kind: string; file: string }) =>
          f.kind === "diff-echo-test" && f.file === c.testFile
        ),
        `${c.branch}: expected diff-echo-test: ${r.stdout}`,
      );
    }

    // 2. Existing file invariant + generic basename in different path pass clean
    git(dir, "switch", "main");
    git(dir, "switch", "-c", "feat/clean-invariants");
    git(dir, "rm", "src/old/index.ts");
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(
      join(dir, "tests/invariants.test.ts"),
      [
        'assert.equal(existsSync("src/keep.ts"), true);',
        'assert.equal(existsSync("src/new/index.ts"), true);',
        'assert.equal(existsSync("index.ts"), false);',
      ].join("\n") + "\n",
    );
    git(dir, "add", "tests/invariants.test.ts");
    git(dir, "commit", "-m", "Delete src/old/index.ts with unrelated checks");
    let r = runAssay(["test-audit", "--repo", dir]);
    assert.equal(r.status, 0);
    let data = JSON.parse(r.stdout);
    assert.equal(data.ok, true, r.stdout);
    assert.deepEqual(data.findings, []);

    // 3. Removing a branch-added diff-echo-test during review never triggers deleted-assertion
    git(dir, "switch", "main");
    git(dir, "switch", "-c", "feat/remove-echo");
    git(dir, "rm", "assets/old.txt");
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(
      join(dir, "tests/echo.test.ts"),
      'assert.equal(existsSync("assets/old.txt"), false);\n',
    );
    git(dir, "add", "tests/echo.test.ts");
    git(dir, "commit", "-m", "Add echo test");
    git(dir, "rm", "tests/echo.test.ts");
    git(dir, "commit", "-m", "Fix: remove branch-added diff-echo test");
    r = runAssay(["test-audit", "--repo", dir]);
    assert.equal(r.status, 0);
    data = JSON.parse(r.stdout);
    assert.equal(data.ok, true, r.stdout);
    assert.deepEqual(data.findings, []);
  } finally {
    cleanup();
  }
});

test("test-audit flags layout-lock-test: added tests banning a literal repo path not deleted on the branch", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    mkdirSync(join(dir, "docs/adr"), { recursive: true });
    writeFileSync(join(dir, "docs/adr/0007-no-root-config.md"), "# 7\n");
    writeFileSync(join(dir, ".mcp.json"), "{}\n");
    mkdirSync(join(dir, "docs/agents"), { recursive: true });
    writeFileSync(join(dir, "docs/agents/x.md"), "x\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "Seed");
    git(dir, "rm", "-r", "-q", "docs/agents");
    git(dir, "commit", "-m", "Delete docs/agents in an earlier change");
    git(dir, "push", "origin", "main");

    const audit = (
      branch: string,
      file: string,
      body: string,
      del?: string,
    ) => {
      git(dir, "switch", "main");
      git(dir, "switch", "-c", branch);
      if (del) git(dir, "rm", del);
      mkdirSync(join(dir, dirname(file)), { recursive: true });
      writeFileSync(join(dir, file), body);
      git(dir, "add", "-A");
      git(dir, "commit", "-m", branch);
      const r = runAssay(["test-audit", "--repo", dir]);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout).findings.map((f: { kind: string }) =>
        f.kind
      ) as string[];
    };

    const goSame =
      'if _, err := os.Stat(filepath.Join(root, ".mcp.json")); !os.IsNotExist(err) {\n\tt.Errorf("x")\n}\n';
    assert.deepEqual(audit("ll/go-same", "ci/layout_test.go", goSame), [
      "layout-lock-test",
    ]);
    assert.deepEqual(
      audit(
        "ll/go-split",
        "ci/split_test.go",
        '_, err := os.Stat(filepath.Join(repoRoot, ".mcp.json"))\nif !os.IsNotExist(err) {\n\tt.Fatal("x")\n}\n',
      ),
      ["layout-lock-test"],
    );
    assert.deepEqual(
      audit("ll/deleted", "ci/del_test.go", goSame, ".mcp.json"),
      ["diff-echo-test"],
    );
    assert.deepEqual(
      audit(
        "ll/tmp",
        "ci/tmp_test.go",
        'if _, err := os.Stat(filepath.Join(tmp, "state")); !os.IsNotExist(err) {\n\tt.Errorf("x")\n}\n',
      ),
      [],
    );
    assert.deepEqual(
      audit("ll/adr", "ci/adr_test.go", "// ADR-0007\n" + goSame),
      [],
    );
    assert.deepEqual(
      audit("ll/fake-adr", "ci/fake_test.go", "// ADR-0099\n" + goSame),
      ["layout-lock-test"],
    );
    assert.deepEqual(
      audit(
        "ll/js-false",
        "tests/a.test.ts",
        'expect(existsSync("docs/agents")).toBe(false);\n',
      ),
      ["layout-lock-test"],
    );
    assert.deepEqual(
      audit(
        "ll/js-eq",
        "tests/b.test.ts",
        'assert.equal(existsSync("docs/agents"), false);\n',
      ),
      ["layout-lock-test"],
    );
    assert.deepEqual(
      audit(
        "ll/js-true",
        "tests/c.test.ts",
        'assert.equal(existsSync("dist/out.js"), true);\n',
      ),
      [],
    );
    assert.deepEqual(
      audit(
        "ll/py",
        "tests/test_x.py",
        'assert not os.path.exists("docs/agents")\n',
      ),
      ["layout-lock-test"],
    );
    assert.deepEqual(
      audit("ll/sh", "tests/test_x.sh", '[ ! -e ".mcp.json" ]\n'),
      ["layout-lock-test"],
    );
    assert.deepEqual(
      audit(
        "ll/never",
        "tests/d.test.ts",
        'assert.equal(existsSync("never/was"), false);\n',
      ),
      [],
    );
  } finally {
    cleanup();
  }
});

test("verify-claims reads claims from a file, and steers a file path given as --claims-json", () => {
  const { dir, cleanup } = makeTempRepo({ bare: false });
  try {
    writeFileSync(
      join(dir, "a.ts"),
      "export const a = 1;\nexport const b = 2;\n",
    );
    git(dir, "add", "a.ts");
    git(dir, "commit", "-m", "Add a.ts");
    const claimsFile = join(dir, "..", `claims-${process.pid}.json`);
    writeFileSync(
      claimsFile,
      JSON.stringify([{
        file: "a.ts",
        line: 2,
        severity: "blocker",
        message: "m",
      }]),
    );
    try {
      const r = runAssay([
        "verify-claims",
        "--repo",
        dir,
        "--claims",
        claimsFile,
      ]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).accepted.length, 1);
      const wrong = runAssay([
        "verify-claims",
        "--repo",
        dir,
        "--claims-json",
        claimsFile,
      ]);
      assert.equal(wrong.status, 2, wrong.stdout);
      assert.match(wrong.stderr, /use --claims <file>/);
    } finally {
      rmSync(claimsFile, { force: true });
    }
  } finally {
    cleanup();
  }
});

test("prepare names the fix commit's title form, even in a repo that declares none", () => {
  const { dir, cleanup } = makeTempRepo({ bare: false });
  try {
    const r = runAssay(["prepare", "--repo", dir]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      JSON.parse(r.stdout).leads.commitConvention,
      "Fix: <what broke>",
    );
  } finally {
    cleanup();
  }
});
