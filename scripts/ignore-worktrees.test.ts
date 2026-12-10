// Checks that hermetic keeps .worktrees/ out of git status however its
// worktrees were made: by plain git worktree add or wt, not only by its own
// branch-change rewrite.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { decide } from "../plugins/hermetic/lib/main-checkout.ts";
import { sweep } from "../plugins/hermetic/lib/sweep.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-ignore.")));
after(() => rmSync(scratch, { recursive: true, force: true }));
process.env.XDG_STATE_HOME = join(scratch, "state");
const emptyConfig = join(scratch, "gitconfig");
writeFileSync(emptyConfig, "");
process.env.GIT_CONFIG_GLOBAL = emptyConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const ok = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  return (r.stdout ?? "").trim();
};

let n = 0;
// A repo that declares nothing, with one commit.
function repo(): string {
  const dir = join(scratch, `r${n++}`);
  ok(scratch, "init", "-q", "-b", "main", dir);
  writeFileSync(join(dir, "README.md"), "one\n");
  ok(dir, "add", "-A");
  ok(dir, "commit", "-q", "-m", "one");
  return dir;
}
const exclude = (dir: string) =>
  readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
const status = (dir: string) => ok(dir, "status", "--porcelain");

for (
  const [name, run] of [
    ["the next command", (d: string) => decide("ls", d)],
    [
      "a session start",
      (d: string) => sweep(d, { fetch: false, deadline: Date.now() + 5000 }),
    ],
  ] as const
) {
  test(`${name} ignores a .worktrees folder plain git worktree add made`, () => {
    const dir = repo();
    ok(dir, "worktree", "add", "-q", "-b", "x", ".worktrees/x");
    assert.equal(status(dir), "?? .worktrees/");
    run(dir);
    assert.equal(status(dir), "");
    run(dir);
    assert.equal(exclude(dir).split(".worktrees/").length, 2, "added once");
  });
}

test("a repo with no .worktrees folder keeps its exclude file as it is", () => {
  const dir = repo();
  const before = exclude(dir);
  decide("ls", dir);
  assert.equal(exclude(dir), before);
});

test("a repo that already ignores .worktrees gets no exclude line", () => {
  const dir = repo();
  writeFileSync(join(dir, ".gitignore"), ".worktrees/\n");
  ok(dir, "worktree", "add", "-q", "-b", "x", ".worktrees/x");
  const before = exclude(dir);
  decide("ls", dir);
  assert.equal(exclude(dir), before);
});

test("a repo with hermetic turned off is left alone", () => {
  const dir = repo();
  ok(dir, "config", "hermetic.guard", "off");
  ok(dir, "worktree", "add", "-q", "-b", "x", ".worktrees/x");
  decide("ls", dir);
  sweep(dir, { fetch: false, deadline: Date.now() + 5000 });
  assert.equal(status(dir), "?? .worktrees/");
});
