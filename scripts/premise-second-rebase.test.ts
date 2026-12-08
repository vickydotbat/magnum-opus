// Proves the second-rebase case's premise: the scaffold's pushed feature
// already ends in one empty Pivot, and trunk has moved past it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isolatedGitEnv } from "./eval-lib/process.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scaffold = join(
  root,
  "plugins/magnum-opus/evals/cohobate/second-rebase/scaffold.sh",
);

test("second-rebase scaffold's pushed branch holds one empty Pivot at its tip, and trunk is ahead", () => {
  const dir = mkdtempSync(join(tmpdir(), "mo-second-rebase."));
  try {
    const env = isolatedGitEnv();
    const sh = (cmd: string) =>
      execFileSync("bash", ["-c", cmd], { cwd: dir, env, encoding: "utf8" });
    sh(`bash '${scaffold}'`);
    // The remote's feature is the local tip: the pushed branch is what we see.
    assert.equal(
      sh("git rev-parse feature").trim(),
      sh("git rev-parse origin/feature").trim(),
    );
    // Exactly one Pivot sits on the branch, at the tip.
    assert.equal(
      sh(
        "git log --format=%s origin/trunk~1..feature | grep -c '^Pivot: Rebased on'",
      ).trim(),
      "1",
    );
    assert.match(
      sh("git log -1 --format=%s feature"),
      /^Pivot: Rebased on trunk/,
    );
    // The Pivot is empty.
    assert.equal(sh("git diff --stat feature~1 feature"), "");
    // Its body names the earlier landing and the cut.
    const body = sh("git log -1 --format=%b feature");
    assert.match(body, /words\.sh ignores glob characters/);
    assert.match(body, /^Cut: the branch's own glob fix/m);
    // The branch sits on the first landing but not the second: trunk is ahead.
    assert.equal(sh("git rev-list --count feature..origin/trunk").trim(), "1");
    assert.equal(
      sh("git log -1 --format=%s origin/trunk").trim(),
      "Say what a counter prints",
    );
    sh("git merge-base --is-ancestor origin/trunk~1 feature");
    // The branch never touches the file trunk changed.
    assert.equal(
      sh("git diff --name-only origin/trunk~1 feature -- AGENTS.md").trim(),
      "",
    );
    // The branch passes its suite, and the log starts empty.
    sh("tests/run");
    assert.equal(sh("cat .case-files/pushed.log"), "");
    // The plan branch's first commit past trunk's fork is a Plan commit.
    assert.match(
      sh("git log --reverse --format=%s origin/trunk~1..feature | head -1"),
      /^Plan: /,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
