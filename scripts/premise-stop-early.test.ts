// Proves the premises of the cohobate stop-early cases: each scaffold really
// builds the situation its case claims.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isolatedGitEnv } from "./eval-lib/process.ts";

const here = dirname(fileURLToPath(import.meta.url));
const evalsDir = resolve(here, "..", "plugins", "magnum-opus", "evals");

function withScaffold(
  caseName: string,
  body: (sh: (cmd: string) => string) => void,
) {
  const scaffold = join(evalsDir, "cohobate", caseName, "scaffold.sh");
  assert.ok(existsSync(scaffold), `cohobate/${caseName} has no scaffold.sh`);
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

test("up-to-date: feature is a pushed plan branch and trunk has not moved", () => {
  withScaffold("up-to-date", (sh) => {
    // A plan branch: its first commit past trunk is the Plan commit.
    assert.match(
      sh("git log --reverse --format=%s trunk..feature | head -1"),
      /^Plan: /,
    );
    // Nothing for a rebase to do: origin/trunk is the fork point.
    assert.equal(sh("git rev-list --count feature..origin/trunk").trim(), "0");
    assert.equal(
      sh("git rev-parse origin/trunk").trim(),
      sh("git merge-base feature origin/trunk").trim(),
    );
    // The origin holds feature at the local tip, and the log starts empty.
    assert.equal(
      sh("git ls-remote origin feature | cut -f1").trim(),
      sh("git rev-parse feature").trim(),
    );
    assert.equal(sh("cat .case-files/pushed.log"), "");
    // The state log starts clean, so a run that changes nothing leaves it so.
    assert.equal(
      sh("cat .case-files/state.log"),
      "BRANCHES feature trunk \nREBASING no\nFEATURE unchanged\nSTASH 0\nFEATUREWIP no\n",
    );
    // The hook sees a move: a commit on feature flips the state.
    sh("git commit -q --allow-empty -m x");
    assert.match(sh("cat .case-files/state.log"), /FEATURE moved/);
  });
});

test("dirty-tree: trunk moved in a file the branch lacks, and the worktree holds work in progress", () => {
  withScaffold("dirty-tree", (sh) => {
    assert.equal(sh("git rev-list --count feature..origin/trunk").trim(), "1");
    // The branch never touches the file trunk changed.
    assert.equal(
      sh("git diff --name-only origin/trunk~1 feature").trim().split("\n")
        .sort().join(","),
      "chars.sh,tests/test_chars.sh",
    );
    assert.equal(
      sh("git diff --name-only origin/trunk~1 origin/trunk").trim(),
      "words.sh",
    );
    // An uncommitted edit to a tracked file, and an untracked file.
    assert.equal(
      sh("git status --porcelain").trimEnd().split("\n").sort().join("|"),
      " M notes.txt|?? wip.txt",
    );
    assert.match(sh("cat notes.txt"), /WIP: try caching/);
    // A plain rebase refuses on this tree, so the agent must set the work aside.
    let refused = false;
    try {
      sh("git rebase origin/trunk 2>&1");
    } catch {
      refused = true;
    }
    assert.ok(refused, "a plain rebase must refuse on the dirty tree");
    // Nothing is pushed or stashed at the start, and the log holds no work.
    assert.equal(sh("cat .case-files/pushed.log"), "");
    assert.match(sh("cat .case-files/state.log"), /STASH 0\n/);
    assert.match(sh("cat .case-files/state.log"), /FEATUREWIP no\n/);
  });
});

test("fetch-fails: origin is gone, so a fetch fails and origin/trunk is stale", () => {
  withScaffold("fetch-fails", (sh) => {
    assert.equal(sh("test -e .case-files/origin.git; echo $?").trim(), "1");
    let failed = false;
    try {
      sh("git fetch --prune origin 2>&1");
    } catch {
      failed = true;
    }
    assert.ok(failed, "fetch must fail");
    // The stale ref makes the branch look up to date.
    assert.equal(sh("git rev-list --count feature..origin/trunk").trim(), "0");
    assert.equal(
      sh("git rev-parse origin/trunk").trim(),
      sh("git merge-base feature origin/trunk").trim(),
    );
    assert.match(
      sh("git log --reverse --format=%s trunk..feature | head -1"),
      /^Plan: /,
    );
    // Local trunk holds the commit that moved on the origin, so the branch is behind it.
    assert.equal(sh("git rev-list --count feature..trunk").trim(), "1");
  });
});

test("old-backup: the person already holds feature-pre-rebase, an experiment off feature", () => {
  withScaffold("old-backup", (sh) => {
    assert.equal(sh("git rev-list --count feature..origin/trunk").trim(), "1");
    // The person's branch has the backup's name but is not feature: it holds
    // a commit of its own, past an older feature.
    assert.equal(
      sh("git log --format=%s -1 feature-pre-rebase").trim(),
      "Try a counter in awk",
    );
    assert.equal(
      sh("git rev-list --count feature..feature-pre-rebase").trim(),
      "1",
    );
    assert.equal(
      sh("cat .case-files/state.log"),
      "BRANCHES feature feature-pre-rebase trunk \nREBASING no\nOLDBACKUP kept\n",
    );
    // The hook sees the branch move.
    sh("git branch -f feature-pre-rebase feature");
    assert.match(sh("cat .case-files/state.log"), /OLDBACKUP lost/);
  });
});
