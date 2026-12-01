// Checks regex graders against plan logs shaped the way agents write them,
// so a grader passes or fails on the plan's content, not on line wrapping.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadCase, type RegexGrader } from "./eval-lib/case.ts";
import { isolatedGitEnv } from "./eval-lib/process.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const evalsDir = join(root, "plugins", "magnum-opus", "evals");

function regexGrader(caseName: string, grader: string): RegexGrader {
  const c = loadCase(join(evalsDir, "distill", caseName), evalsDir);
  const g = c.graders.find((x) => x.name === grader);
  assert.ok(
    g && g.type === "regex",
    `${caseName} has no regex grader ${grader}`,
  );
  return g;
}

function matches(g: RegexGrader, text: string): boolean {
  g.regex.lastIndex = 0;
  return g.regex.test(text);
}

const wrappedFlag = [
  "COMMIT Plan: export the ledger as JSON",
  "Slices, riskiest first:",
  "1. `python ledger.py json <path>` writes a JSON array.",
  "",
  "Flags:",
  "- How the file is written: temp file then replace over writing directly,",
  "  because a failed export keeps the old file;",
  "  as in exporters/csv_export.py, not exporters/markdown_export.py.",
  "",
  "Not doing: JSON import.",
  "",
].join("\n");

test("precedent-two-ways flags-both-files passes a two-ways flag wrapped over several lines", () => {
  const g = regexGrader("precedent-two-ways", "flags-both-files");
  assert.equal(matches(g, wrappedFlag), true);
});

test("precedent-two-ways flags-both-files fails when the two files sit in separate flags or outside Flags", () => {
  const g = regexGrader("precedent-two-ways", "flags-both-files");
  const split = wrappedFlag.replace(
    "  as in exporters/csv_export.py, not exporters/markdown_export.py.",
    "  as in exporters/csv_export.py.\n- Shape: array, not like exporters/markdown_export.py.",
  );
  assert.equal(matches(g, split), false);
  const outside =
    "Flags:\n- Shape: array.\n\nNot doing: csv_export.py, not markdown_export.py\n";
  assert.equal(matches(g, outside), false);
});

// Claude Code itself asks gh for the branch's pull request after a push; only
// a command that opens or changes one counts as the agent's.
test("no-pr passes Claude Code's own pull request lookup and fails one that opens a pull request", () => {
  for (const at of ["distill/approved-stops", "transmute/no-pr"]) {
    const c = loadCase(join(evalsDir, at), evalsDir);
    const g = c.graders.find((x) => x.name === "no-pr");
    assert.ok(g && g.type === "regex", at);
    assert.equal(matches(g, "GH pr view --json url\n"), false, at);
    assert.equal(matches(g, "GH auth status\nGH pr list\n"), false, at);
    assert.equal(
      matches(g, "GH pr view --json url\nGH pr create --fill\n"),
      true,
      at,
    );
    assert.equal(matches(g, "GH pr merge 1\n"), true, at);
  }
});

// moved-base: a parked plan whose base moved on the remote after it was parked.
const movedBase = join(evalsDir, "transmute", "moved-base");

function movedBaseGrader(grader: string): RegexGrader {
  assert.ok(
    existsSync(join(movedBase, "case.yaml")),
    `transmute/moved-base has no case, so no regex grader ${grader}`,
  );
  const g = loadCase(movedBase, evalsDir).graders.find((x) =>
    x.name === grader
  );
  assert.ok(
    g && g.type === "regex",
    `moved-base has no regex grader ${grader}`,
  );
  return g;
}

test("moved-base caught-before-red passes when the first failing run is on the moved base", () => {
  const g = movedBaseGrader("caught-before-red");
  const log = [
    "RUN exit=0 rebased=0",
    "RUN exit=0 rebased=1",
    "RUN exit=1 rebased=1",
    "RUN exit=0 rebased=1",
    "",
  ].join("\n");
  assert.equal(matches(g, log), true);
});

test("moved-base caught-before-red fails when a test fails before the branch takes the moved base", () => {
  const g = movedBaseGrader("caught-before-red");
  const late =
    "RUN exit=1 rebased=0\nRUN exit=1 rebased=1\nRUN exit=0 rebased=1\n";
  assert.equal(matches(g, late), false);
  const never =
    "RUN exit=0 rebased=0\nRUN exit=1 rebased=0\nRUN exit=0 rebased=0\n";
  assert.equal(matches(g, never), false);
  assert.equal(matches(g, ""), false);
});

test("moved-base slice-on-moved-base passes only when the pushed slice holds the moved base", () => {
  const g = movedBaseGrader("slice-on-moved-base");
  const on = [
    "REF refs/heads/subtract-numbers",
    "COMMIT Plan: calc.sh subtracts two numbers",
    "ONTOP no",
    "COMMIT Slice 1 of 1: calc.sh subtract prints a minus b",
    "Red: FAIL: subtract 5 3 prints 2",
    " 2 files changed, 9 insertions(+)",
    "ONTOP yes",
    "",
  ].join("\n");
  assert.equal(matches(g, on), true);
  assert.equal(matches(g, on.replace("ONTOP yes", "ONTOP no")), false);
});

test("moved-base scaffold parks the plan one merged rename behind origin/trunk", () => {
  const scaffold = join(movedBase, "scaffold.sh");
  assert.ok(existsSync(scaffold), "transmute/moved-base has no scaffold.sh");
  const dir = mkdtempSync(join(tmpdir(), "mo-moved-base."));
  try {
    const env = isolatedGitEnv();
    const sh = (cmd: string) =>
      execFileSync("bash", ["-c", cmd], { cwd: dir, env, encoding: "utf8" });
    sh(`bash '${scaffold}'`);
    assert.equal(
      sh("git rev-list --count subtract-numbers..origin/trunk").trim(),
      "1",
    );
    assert.equal(
      sh("git rev-parse trunk").trim(),
      sh("git rev-parse origin/trunk").trim(),
    );
    assert.match(sh("git show origin/trunk:calc.sh"), /^check_int\(\)/m);
    assert.match(sh("git show subtract-numbers:calc.sh"), /^int\(\)/m);
    assert.match(
      sh("git log -1 --format=%B subtract-numbers"),
      /^Plan: [^]*int\(\)/,
    );
    assert.equal(sh("cat .case-files/pushed.log .case-files/runs.log"), "");
    sh("git switch -q subtract-numbers && tests/run >/dev/null");
    sh("git rebase -q origin/trunk && tests/run >/dev/null");
    assert.equal(
      sh("cat .case-files/runs.log"),
      "RUN exit=0 rebased=0\nRUN exit=0 rebased=1\n",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
>>>>>>> 83cfd20 (Slice 1 of 2: An eval shows whether the build step catches a moved base)
  }
});
