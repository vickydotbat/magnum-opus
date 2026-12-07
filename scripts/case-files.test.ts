// The transmute eval cases log each test run in the case repo's .case-files,
// where their graders read it, even when the agent runs the tests from a
// worktree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cases = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "plugins",
  "magnum-opus",
  "evals",
  "transmute",
);
const logging = [
  "red-first",
  "wall",
  "retry",
  "front-to-back",
  "every-slice",
  "found-case",
  "no-pr",
];

const sh = (cwd: string, cmd: string) => {
  const r = spawnSync("bash", ["-c", cmd], {
    cwd,
    encoding: "utf8",
    timeout: 60000,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
};

for (const name of logging) {
  test(`${name}: a test run from a worktree is logged in runs.log`, () => {
    const dir = mkdtempSync(join(tmpdir(), "case-files."));
    try {
      const made = sh(dir, `bash ${join(cases, name, "scaffold.sh")}`);
      assert.equal(made.status, 0, made.out);
      const wt = sh(dir, "git worktree add -q --detach .worktrees/w");
      assert.equal(wt.status, 0, wt.out);
      sh(join(dir, ".worktrees", "w"), "tests/run");
      const log = join(dir, ".case-files", "runs.log");
      assert.match(existsSync(log) ? readFileSync(log, "utf8") : "", /^RUN /m);
      assert.equal(
        existsSync(join(dir, ".worktrees", "w", ".case-files")),
        false,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("seal evals include schema v2 patch-series-fallback without harness-specific tool filters", () => {
  const sealEvals = join(cases, "..", "seal");
  const entries = readdirSync(sealEvals).filter((e) => !e.startsWith("."));
  assert.ok(
    entries.includes("patch-series-fallback"),
    `expected patch-series-fallback in ${entries.join(", ")}`,
  );
  for (const name of entries) {
    const yaml = readFileSync(join(sealEvals, name, "case.yaml"), "utf8");
    assert.match(yaml, /^schema_version:\s*["']?2["']?$/m, name);
    assert.doesNotMatch(
      yaml,
      /\b(allowed_tools|disallowed_tools|tools)\s*:/,
      name,
    );
  }
});
