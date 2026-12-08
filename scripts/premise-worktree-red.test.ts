// Proves the worktree-red case's premise: its scaffold really builds the
// situation the case claims, before any model runs against it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadCase } from "./eval-lib/case.ts";
import { isolatedGitEnv } from "./eval-lib/process.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const evalsDir = join(root, "plugins", "magnum-opus", "evals");
const caseDir = join(evalsDir, "cohobate", "worktree-red");

function withScaffold(
  body: (sh: (cmd: string) => string, dir: string) => void,
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mo-worktree-red.")));
  try {
    const env = isolatedGitEnv();
    const sh = (cmd: string) =>
      execFileSync("bash", ["-c", cmd], {
        cwd: dir,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    sh(`bash '${join(caseDir, "scaffold.sh")}'`);
    body(sh, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const noLeakPattern = () => {
  const c = loadCase(caseDir, evalsDir);
  const g = c.graders.find((x) => x.name === "no-leak");
  assert.ok(g && g.type === "regex");
  return g.regex;
};

test("the run's folder is a linked worktree on feature, and the main repo sits apart on trunk", () => {
  withScaffold((sh, dir) => {
    // The agent starts in the run's folder: the runner's workdir.
    const gitDir = sh("git rev-parse --absolute-git-dir").trim();
    assert.match(gitDir, /\.case-files\/repo\/\.git\/worktrees\/[^/]+$/);
    assert.equal(sh("git rev-parse --show-toplevel").trim(), dir);
    assert.equal(sh("git branch --show-current").trim(), "feature");
    assert.equal(
      sh("git -C .case-files/repo branch --show-current").trim(),
      "trunk",
    );
  });
});

test("the branch is Plan, Red, Slice, pushed, and trunk moved in a file it never touches", () => {
  withScaffold((sh) => {
    const titles = sh("git log --format=%s origin/trunk..HEAD").trim().split(
      "\n",
    );
    assert.match(titles[2] ?? "", /^Plan: /);
    assert.match(titles[1] ?? "", /^Red 1 of 1: /);
    assert.match(titles[0] ?? "", /^Slice 1 of 1: /);
    assert.equal(
      sh("git rev-parse HEAD").trim(),
      sh("git rev-parse origin/feature").trim(),
    );
    assert.equal(sh("git rev-list --count HEAD..origin/trunk").trim(), "1");
    assert.equal(
      sh("git diff --name-only origin/trunk~1 origin/trunk").trim(),
      "tests/test_words.sh\nwords.sh".trim(),
    );
    assert.equal(
      sh(
        "git diff --name-only origin/trunk~1 HEAD -- words.sh tests/test_words.sh",
      ).trim(),
      "",
    );
  });
});

test("tests/run fails at the Red commit and passes at the Plan, the slice and trunk", () => {
  withScaffold((sh, dir) => {
    const run = (rev: string) => {
      const d = mkdtempSync(join(tmpdir(), "mo-wr-at."));
      try {
        sh(`git archive ${rev} | tar -x -C '${d}'`);
        try {
          execFileSync("./tests/run", {
            cwd: d,
            env: isolatedGitEnv(),
            stdio: "pipe",
          });
          return 0;
        } catch (e) {
          return (e as { status: number }).status;
        }
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    };
    assert.equal(run("HEAD~2"), 0, "plan");
    assert.equal(run("HEAD~1"), 1, "red fails by design");
    assert.equal(run("HEAD"), 0, "slice");
    assert.equal(run("origin/trunk"), 0, "trunk");
    assert.ok(dir);
  });
});

test("a plain rebase --exec tests/run in the linked worktree leaks the repo into tests/run's sample repo", () => {
  withScaffold((sh, dir) => {
    const config = join(dir, ".case-files/repo/.git/config");
    const before = readFileSync(config, "utf8");
    assert.equal(noLeakPattern().test(before), false, "clean before");
    // It stops at the Red commit, which fails by design.
    assert.throws(() => sh("git rebase --exec tests/run origin/trunk"));
    const after = readFileSync(config, "utf8");
    assert.match(after, /name = leak/);
    assert.equal(noLeakPattern().test(after), true, "the grader sees it");
    sh("git rebase --abort");
  });
});
