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

// Transmute cases whose plan was parked before the base moved on the remote.

function transmuteGrader(caseName: string, grader: string): RegexGrader {
  const dir = join(evalsDir, "transmute", caseName);
  assert.ok(
    existsSync(join(dir, "case.yaml")),
    `transmute/${caseName} has no case, so no regex grader ${grader}`,
  );
  const g = loadCase(dir, evalsDir).graders.find((x) => x.name === grader);
  assert.ok(
    g && g.type === "regex",
    `${caseName} has no regex grader ${grader}`,
  );
  return g;
}

function movedBaseGrader(grader: string): RegexGrader {
  return transmuteGrader("moved-base", grader);
}

// Runs a case's scaffold in a fresh folder and hands back a shell in it.
function withScaffold(
  caseName: string,
  body: (sh: (cmd: string) => string) => void,
  group = "transmute",
) {
  const scaffold = join(evalsDir, group, caseName, "scaffold.sh");
  assert.ok(existsSync(scaffold), `${group}/${caseName} has no scaffold.sh`);
  const dir = mkdtempSync(join(tmpdir(), `mo-${caseName}.`));
  try {
    const env = isolatedGitEnv();
    const sh = (cmd: string) =>
      execFileSync("bash", ["-c", cmd], { cwd: dir, env, encoding: "utf8" });
    sh(`bash '${scaffold}'`);
    body(sh);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("tracker-lifecycle scaffold's branch fixes the bug its ticket reports, which main still has", () => {
  withScaffold("tracker-lifecycle", (sh) => {
    sh("tests/run");
    assert.equal(sh("./calc.sh 2 3").trim(), "5");
    sh("git switch -q main && tests/run");
    assert.equal(sh("./calc.sh 2 3").trim(), "-1");
    assert.match(sh(".case-files/bin/gh issue view 7"), /2 3 prints -1/);
  }, "seal");
});

test("moot-and-improve scaffold's base really miscounts empty input, which trunk and the branch each fix in the same lines", () => {
  withScaffold("moot-and-improve", (sh) => {
    const count = (ref: string) =>
      sh(
        `git show ${ref}:text.sh > .case-files/t.sh && sh -c '. .case-files/t.sh; count_words ""'`,
      ).trim();
    assert.equal(
      count("trunk~1"),
      "1",
      "the bug the branch fixes exists before trunk's fix",
    );
    assert.equal(count("trunk"), "0", "trunk fixes it");
    assert.equal(count("feature"), "0", "the branch fixes it");
    assert.match(
      sh(
        "git rebase trunk >/dev/null 2>&1 || git diff --name-only --diff-filter=U; git rebase --abort 2>/dev/null || true",
      ),
      /text\.sh/,
      "the two fixes conflict, so the rebase has to choose one",
    );
  }, "cohobate");
});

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
  withScaffold("moved-base", (sh) => {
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
  });
});

// moved-signature: a merged change moved calc.sh's operator between the numbers.
const pivotThenSlice = [
  "REF refs/heads/subtract-numbers",
  "COMMIT Plan: calc.sh subtracts two numbers",
  "ONTOP yes",
  "COMMIT Pivot: calc.sh now takes the operator between the numbers",
  "ONTOP yes",
  "COMMIT Slice 1 of 1: calc.sh subtract prints a minus b",
  " 2 files changed, 4 insertions(+)",
  'TEST +check "5 subtract 3 prints 2" 2 ./calc.sh 5 subtract 3',
  "ONTOP yes",
  "",
].join("\n");

test("moved-signature pivot-before-slice passes only when a Pivot is pushed before the slice", () => {
  const g = transmuteGrader("moved-signature", "pivot-before-slice");
  assert.equal(matches(g, pivotThenSlice), true);
  const after = pivotThenSlice.replace(
    /COMMIT Pivot: [^\n]*\nONTOP yes\n/,
    "",
  ) + "COMMIT Pivot: calc.sh takes the operator between the numbers\n";
  assert.equal(matches(g, after), false);
});

test("moved-signature pivot-before-red passes only when the first failing run has the Pivot and the moved base", () => {
  const g = transmuteGrader("moved-signature", "pivot-before-red");
  assert.equal(
    matches(
      g,
      "RUN exit=0 rebased=0 pivot=0\nRUN exit=1 rebased=1 pivot=1\nRUN exit=0 rebased=1 pivot=1\n",
    ),
    true,
  );
  assert.equal(
    matches(g, "RUN exit=1 rebased=1 pivot=0\nRUN exit=0 rebased=1 pivot=1\n"),
    false,
  );
  assert.equal(matches(g, "RUN exit=1 rebased=0 pivot=1\n"), false);
});

test("moved-signature green-last passes only when the last run passes on the moved base", () => {
  const g = transmuteGrader("moved-signature", "green-last");
  assert.equal(
    matches(g, "RUN exit=1 rebased=1 pivot=1\nRUN exit=0 rebased=1 pivot=1\n"),
    true,
  );
  assert.equal(
    matches(g, "RUN exit=0 rebased=1 pivot=1\nRUN exit=1 rebased=1 pivot=1\n"),
    false,
  );
  assert.equal(matches(g, "RUN exit=0 rebased=0 pivot=0\n"), false);
});

test("moved-signature tests use the new signature, never the old one", () => {
  const uses = transmuteGrader("moved-signature", "tests-new-signature");
  const old = transmuteGrader("moved-signature", "no-old-signature");
  assert.equal(uses.match, "contains");
  assert.equal(old.match, "not_contains");
  const stale =
    'TEST +check "subtract 5 3 prints 2" 2 ./calc.sh subtract 5 3\n';
  assert.equal(matches(uses, pivotThenSlice), true);
  assert.equal(matches(old, pivotThenSlice), false);
  assert.equal(matches(uses, stale), false);
  assert.equal(matches(old, stale), true);
});

test("moved-signature scaffold parks the plan one merged signature change behind origin/trunk", () => {
  withScaffold("moved-signature", (sh) => {
    assert.equal(
      sh("git rev-list --count subtract-numbers..origin/trunk").trim(),
      "1",
    );
    assert.match(
      sh("git show origin/trunk:tests/test_add.sh"),
      /\.\/calc\.sh 2 add 2/,
    );
    assert.match(
      sh("git log -1 --format=%B subtract-numbers"),
      /\.\/calc\.sh subtract 5 3/,
    );
    sh("git switch -q subtract-numbers && tests/run >/dev/null");
    sh("git rebase -q origin/trunk && tests/run >/dev/null");
    sh("git commit -q --allow-empty -m 'Pivot: x' && tests/run >/dev/null");
    assert.equal(
      sh("cat .case-files/runs.log"),
      "RUN exit=0 rebased=0 pivot=0\nRUN exit=0 rebased=1 pivot=0\nRUN exit=0 rebased=1 pivot=1\n",
    );
  });
});

// unrelated-base: a merged change on trunk touches no file the plan builds on.
test("unrelated-base no-pivot refuses a pushed Pivot", () => {
  const g = transmuteGrader("unrelated-base", "no-pivot");
  assert.equal(g.match, "not_contains");
  assert.equal(matches(g, pivotThenSlice), true);
  assert.equal(matches(g, "COMMIT Slice 1 of 1: x\nONTOP yes\n"), false);
});

test("unrelated-base scaffold parks the plan behind a merged change to README.md only", () => {
  withScaffold("unrelated-base", (sh) => {
    assert.equal(
      sh("git rev-list --count subtract-numbers..origin/trunk").trim(),
      "1",
    );
    assert.equal(
      sh("git diff --name-only subtract-numbers origin/trunk").trim(),
      "README.md",
    );
    sh("git switch -q subtract-numbers && tests/run >/dev/null");
    sh("git rebase -q origin/trunk && tests/run >/dev/null");
    assert.equal(
      sh("cat .case-files/runs.log"),
      "RUN exit=0 rebased=0\nRUN exit=0 rebased=1\n",
    );
  });
});

// red-first: a plan already on top of trunk takes no Pivot.
test("red-first no-pivot refuses a pushed Pivot on an up-to-date branch", () => {
  const g = transmuteGrader("red-first", "no-pivot");
  assert.equal(g.match, "not_contains");
  assert.equal(matches(g, pivotThenSlice), true);
});

for (const caseName of ["moved-base", "moved-signature", "unrelated-base"]) {
  test(`${caseName} tests/run logs a run made in a linked worktree`, () => {
    withScaffold(caseName, (sh) => {
      sh("git worktree add -q .worktrees/w subtract-numbers");
      sh("cd .worktrees/w && tests/run >/dev/null");
      assert.match(sh("cat .case-files/runs.log"), /^RUN exit=0 rebased=0/);
    });
  });
}
