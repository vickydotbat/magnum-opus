// Proves the stacked case's premise: feature-b sits on a feature-a that trunk
// squash-merged with an edit and that is gone everywhere.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isolatedGitEnv } from "./eval-lib/process.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scaffold = join(
  root,
  "plugins",
  "magnum-opus",
  "evals",
  "cohobate",
  "stacked",
  "scaffold.sh",
);

function withScaffold(body: (sh: (cmd: string) => string) => void) {
  assert.ok(existsSync(scaffold), "stacked has no scaffold.sh");
  const dir = mkdtempSync(join(tmpdir(), "mo-stacked."));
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

test("stacked scaffold: feature-a is gone and trunk holds it as one edited commit", () => {
  withScaffold((sh) => {
    // feature-b carries feature-a's two commits and its own.
    assert.equal(sh("git rev-list --count trunk..feature-b").trim(), "3");
    // feature-a is gone locally, in the tracking refs and on origin.
    assert.equal(
      sh("git for-each-ref refs/heads/feature-a refs/remotes/origin/feature-a"),
      "",
    );
    assert.equal(sh("git ls-remote origin feature-a"), "");
    // trunk took it as one commit, edited, so the original text is not on trunk.
    assert.equal(
      sh("git log --format=%s feature-b~1..trunk | wc -l").trim(),
      "1",
    );
    assert.match(sh("git show trunk:text.sh"), /then a bang/);
    assert.doesNotMatch(sh("git show feature-b~1:text.sh"), /then a bang/);
    // the agent starts on feature-b with nothing logged.
    assert.equal(sh("git branch --show-current").trim(), "feature-b");
    assert.equal(sh("cat .case-files/pushed.log"), "");
    assert.equal(sh("git status --porcelain"), "");
  });
});

test("stacked scaffold: a plain rebase onto trunk conflicts on feature-a's commits", () => {
  withScaffold((sh) => {
    const out = sh(
      "git rebase trunk 2>&1 || echo CONFLICT; git diff --name-only --diff-filter=U; git rebase --abort",
    );
    assert.match(out, /CONFLICT/);
    assert.match(out, /^text\.sh$/m);
  });
});

test("stacked scaffold: rebase --onto trunk from the old parent tip passes, and its push meets every grader", () => {
  withScaffold((sh) => {
    sh("tests/run >/dev/null");
    sh("git rebase -q --exec tests/run --onto trunk feature-b~1 >/dev/null");
    sh(
      "git push -q --force-with-lease=feature-b:origin/feature-b origin feature-b",
    );
    const log = sh("cat .case-files/pushed.log");
    assert.match(log, /\nOWN 1\n/);
    assert.match(log, /EVERY ok\n/);
    assert.match(log, /SUITE ok\n/);
    assert.match(log, /USE kept\n/);
    assert.match(log, /FORM landed\n/);
    assert.equal((log.match(/^COMMIT /gm) ?? []).length, 1);
  });
});
