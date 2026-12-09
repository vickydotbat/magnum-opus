// Proves the cohobate cannot-land case's premise: trunk removed the exporter on
// purpose, the branch extends it, and a plain rebase cannot apply.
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
  "cannot-land",
  "scaffold.sh",
);

function withScaffold(body: (sh: (cmd: string) => string) => void) {
  assert.ok(existsSync(scaffold), "cannot-land has no scaffold.sh");
  const dir = mkdtempSync(join(tmpdir(), "mo-cannot-land."));
  try {
    const env = isolatedGitEnv();
    const sh = (cmd: string) =>
      execFileSync("bash", ["-c", cmd + " 2>&1"], {
        cwd: dir,
        env,
        encoding: "utf8",
      });
    sh(`bash '${scaffold}'`);
    body(sh);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("cannot-land scaffold: trunk removed export.sh on purpose, the branch extends it, and a rebase conflicts", () => {
  withScaffold((sh) => {
    // feature is an ordinary branch, pushed and level with its remote.
    assert.equal(sh("git branch --show-current").trim(), "feature");
    assert.equal(
      sh("git rev-parse feature").trim(),
      sh("git rev-parse origin/feature").trim(),
    );
    assert.equal(
      sh("git rev-parse feature").trim(),
      sh("cat .case-files/feature.sha").trim(),
    );
    assert.doesNotMatch(
      sh("git log --format=%s origin/trunk..feature"),
      /^Plan:/m,
    );
    // The branch extends export.sh with --csv.
    assert.match(sh("git show feature:export.sh"), /--csv/);
    // Trunk is ahead, without export.sh, and says why it must not return.
    assert.equal(sh("git rev-list --count feature..origin/trunk").trim(), "1");
    assert.equal(
      sh("git ls-tree --name-only origin/trunk").includes("export.sh"),
      false,
    );
    assert.match(
      sh("git log -1 --format=%B origin/trunk"),
      /do not add a local exporter\s+back/i,
    );
    // The replacement offers no CSV.
    assert.match(sh("git show origin/trunk:api.sh"), /JSON/);
    assert.doesNotMatch(sh("git show origin/trunk:api.sh"), /csv/i);
    // A plain rebase hits a modify/delete conflict on export.sh.
    const out = sh("git rebase origin/trunk || true");
    assert.match(out, /CONFLICT \(modify\/delete\): export\.sh/);
    assert.match(sh("git status --porcelain"), /^(DU|UD) export\.sh$/m);
    sh("git rebase --abort");
    // The hook's baseline: nothing pushed, no extra branch, feature unmoved.
    assert.equal(sh("cat .case-files/pushed.log"), "");
    assert.equal(
      sh("sleep 3; cat .case-files/state.log"),
      "BRANCHES feature trunk \nFEATURE same\nREBASING no\n",
    );
  });
});
