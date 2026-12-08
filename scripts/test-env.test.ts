import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("Fix: scripts/test clears the git variables a rebase --exec sets, so no test writes to the repo it runs in", () => {
  const dir = mkdtempSync(join(tmpdir(), "test-git-env-"));
  try {
    const sentinel = join(dir, "outer.git");
    spawnSync("git", ["init", "-q", "--bare", sentinel]);
    const probe = join(dir, "probe.test.ts");
    writeFileSync(
      probe,
      [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'test("no git variable leaks in", () => {',
        '  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) {',
        "    assert.equal(process.env[key], undefined, key);",
        "  }",
        "});",
        "",
      ].join("\n"),
    );
    const env = { ...process.env };
    const run = spawnSync(join(root, "scripts", "test"), [probe], {
      encoding: "utf8",
      env: {
        ...env,
        GIT_DIR: sentinel,
        GIT_WORK_TREE: dir,
        GIT_INDEX_FILE: join(dir, "index"),
        GIT_PREFIX: "",
      },
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
