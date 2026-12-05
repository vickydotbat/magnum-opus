// proves: transmute/find-the-plan
// proves: transmute/commit-the-slice
// Checks hooks/commit-title.ts in real repos: the commit-msg hook it installs
// refuses a title outside the four forms on a plan branch, passes every other
// branch, and never touches a hook or a config the repo already has.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "plugins", "magnum-opus");
const runTs = join(plugin, "lib", "run-ts");
const script = join(plugin, "hooks", "commit-title.ts");
const dirs: string[] = [];
const roDirs: string[] = [];
after(() => {
  for (const d of roDirs) chmodSync(d, 0o755);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const run = (cwd: string, cmd: string, ...a: string[]) =>
  spawnSync(cmd, a, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  });
const git = (cwd: string, ...a: string[]) => {
  const r = run(cwd, "git", ...a);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commit = (cwd: string, title: string) =>
  run(cwd, "git", "commit", "-q", "--allow-empty", "-m", title);
const install = (cwd: string) => run(cwd, runTs, script, "install");

// A repo with a default branch on its origin, as the build step finds it.
function repo(): string {
  const d = mkdtempSync(join(tmpdir(), "mo-title."));
  dirs.push(d);
  git(d, "init", "-q", "--bare", "-b", "trunk", "origin.git");
  const w = join(d, "work");
  mkdirSync(w);
  git(w, "init", "-q", "-b", "trunk");
  git(w, "commit", "-q", "--allow-empty", "-m", "start");
  git(w, "remote", "add", "origin", join(d, "origin.git"));
  git(w, "push", "-q", "-u", "origin", "trunk");
  git(w, "remote", "set-head", "origin", "--auto");
  return w;
}
function planRepo(): string {
  const w = repo();
  git(w, "switch", "-q", "-c", "a-plan");
  git(w, "commit", "-q", "--allow-empty", "-m", "Plan: something a user sees");
  assert.equal(install(w).status, 0);
  return w;
}
const hookFile = (w: string) =>
  join(w, git(w, "rev-parse", "--git-path", "hooks"), "commit-msg");

test("on a plan branch, fixed stuff is refused with the five forms", () => {
  const w = planRepo();
  const r = commit(w, "fixed stuff");
  assert.notEqual(r.status, 0);
  for (
    const form of [
      "Plan: ",
      "Slice <n> of <total>: ",
      "Red <n> of <total>: ",
      "Pivot: ",
      "Fix: ",
    ]
  ) {
    assert.match(r.stderr, new RegExp(form.replace(/[<>]/g, ".")));
  }
  assert.equal(
    git(w, "log", "-1", "--format=%s"),
    "Plan: something a user sees",
  );
});

test("on a plan branch, each of the four forms commits", () => {
  const w = planRepo();
  for (
    const t of [
      "Fix: empty input crashes the parser",
      "Slice 1 of 2: a user sees a thing",
      "Pivot: the second slice goes",
      "Slice 2 of 2: a user sees another",
    ]
  ) {
    const r = commit(w, t);
    assert.equal(r.status, 0, t + ": " + r.stderr);
  }
});

test("on a plan branch, a Red commit numbered within its total commits", () => {
  const w = planRepo();
  for (const t of ["Red 1 of 3: add failing test", "Red 2 of 2: x"]) {
    const r = commit(w, t);
    assert.equal(r.status, 0, t + ": " + r.stderr);
  }
});

test("a Red commit numbered past its total, at zero, or with no summary, is refused", () => {
  const w = planRepo();
  const r = commit(w, "Red 4 of 3: x");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Red .n. of .total.: /);
  for (
    const t of [
      "Red 0 of 2: x",
      "Red 3 of 2: x",
      "Red 1 of 2:",
      "Red 1 of 2:  ",
    ]
  ) {
    assert.notEqual(commit(w, t).status, 0, t);
  }
});

test("on a branch with no Plan commit, a Red title of any number commits", () => {
  const w = repo();
  assert.equal(install(w).status, 0);
  git(w, "switch", "-q", "-c", "not-a-plan");
  assert.equal(commit(w, "Red 4 of 3: x").status, 0);
  assert.equal(commit(w, "Red 1 of 3: add failing test").status, 0);
});

test("a slice numbered past its total, or a form with no words, is refused", () => {
  const w = planRepo();
  for (
    const t of [
      "Slice 3 of 2: too far",
      "Slice 0 of 2: none",
      "Pivot:",
      "Fix:  ",
      "plan: lower case",
    ]
  ) {
    assert.notEqual(commit(w, t).status, 0, t);
  }
});

test("git's own titles pass: merges, fixups, squashes, amends, reverts and reapplies", () => {
  const w = planRepo();
  for (
    const t of [
      'Merge branch "trunk" into a-plan',
      "fixup! Plan: something a user sees",
      "squash! Plan: something a user sees",
      "amend! Plan: something a user sees",
      'Revert "Fix: empty input crashes the parser"',
      'Reapply "Fix: empty input crashes the parser"',
      "Squashed commit of the following:",
    ]
  ) {
    assert.equal(commit(w, t).status, 0, t);
  }
});

test("comment lines and blank lines before the title are skipped", () => {
  const w = planRepo();
  const msg = join(w, "..", "msg");
  writeFileSync(msg, "# a comment\n\nfixed stuff\n");
  assert.notEqual(
    run(w, "git", "commit", "-q", "--allow-empty", "-F", msg).status,
    0,
  );
  writeFileSync(msg, "# a comment\n\nFix: the thing\n");
  assert.equal(
    run(w, "git", "commit", "-q", "--allow-empty", "-F", msg).status,
    0,
  );
});

test("on a branch with no Plan commit, fixed stuff commits", () => {
  const w = repo();
  assert.equal(install(w).status, 0);
  git(w, "switch", "-q", "-c", "not-a-plan");
  assert.equal(commit(w, "fixed stuff").status, 0);
  git(w, "commit", "-q", "--allow-empty", "-m", "more");
  assert.equal(commit(w, "Plan: late, so not a plan branch").status, 0);
  assert.equal(commit(w, "fixed stuff again").status, 0);
});

test("a commit-msg hook the repo already has stays byte for byte, and the check says it is off", () => {
  const w = repo();
  const f = hookFile(w);
  const own = "#!/bin/sh\n# the repo's own\nexit 0\n";
  writeFileSync(f, own, { mode: 0o755 });
  const r = install(w);
  assert.equal(r.status, 0);
  assert.match(r.stdout + r.stderr, /off/);
  assert.equal(readFileSync(f, "utf8"), own);
});

test("with core.hooksPath set, nothing is written and the config stays as it was", () => {
  const w = repo();
  git(w, "config", "core.hooksPath", "elsewhere");
  const before = readFileSync(join(w, ".git", "config"), "utf8");
  const r = install(w);
  assert.equal(r.status, 0);
  assert.match(r.stdout + r.stderr, /off/);
  assert.equal(existsSync(join(w, "elsewhere", "commit-msg")), false);
  assert.equal(existsSync(join(w, ".git", "hooks", "commit-msg")), false);
  assert.equal(readFileSync(join(w, ".git", "config"), "utf8"), before);
});

test("installing again rewrites only its own hook, to the same bytes", () => {
  const w = planRepo();
  const first = readFileSync(hookFile(w), "utf8");
  assert.equal(install(w).status, 0);
  assert.equal(readFileSync(hookFile(w), "utf8"), first);
});

test("when the plugin moves, the hook passes every commit and says so once", () => {
  const w = planRepo();
  const f = hookFile(w);
  const moved = readFileSync(f, "utf8").split(plugin).join(
    join(w, "..", "gone"),
  );
  writeFileSync(f, moved, { mode: 0o755 });
  const a = commit(w, "fixed stuff");
  assert.equal(a.status, 0);
  assert.match(a.stderr, /again/);
  const b = commit(w, "fixed stuff");
  assert.equal(b.status, 0);
  assert.equal(b.stderr.trim(), "");
});

test("a hooksPath only the shell sets, as a sandbox does, still gets the hook, and says hooks are off here", () => {
  const w = repo();
  const r = spawnSync(runTs, [script, "install"], {
    cwd: w,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: "/dev/null",
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /turns git hooks off/);
  assert.match(
    readFileSync(hookFile(w), "utf8"),
    /magnum-opus commit-title hook/,
  );
});

test("a hooks folder this shell cannot write leaves the check off, with the command to put it in", () => {
  const w = repo();
  // A file where the folder goes stops every writer, root included, as a
  // read-only mount does; a chmod would not stop root.
  const hooks = join(w, ".git", "hooks");
  rmSync(hooks, { recursive: true, force: true });
  writeFileSync(hooks, "");
  const r = install(w);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /off/);
  assert.match(
    r.stdout,
    /commit-title\.ts' 'install'|commit-title\.ts' install/,
  );
  assert.equal(readFileSync(hooks, "utf8"), "");
});

test("a hooksPath the shell sets does not hide one the repo sets: nothing is written", () => {
  const w = repo();
  git(w, "config", "core.hooksPath", "elsewhere");
  const r = spawnSync(runTs, [script, "install"], {
    cwd: w,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: "/dev/null",
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /off/);
  assert.equal(existsSync(join(w, ".git", "hooks", "commit-msg")), false);
});

test("a merged-in branch with older commits does not hide the Plan commit", () => {
  const w = planRepo();
  git(w, "switch", "-q", "-c", "side", "trunk");
  const old = spawnSync(
    "git",
    ["commit", "-q", "--allow-empty", "-m", "old side work"],
    {
      cwd: w,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
        GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z",
      },
    },
  );
  assert.equal(old.status, 0, old.stderr);
  git(w, "switch", "-q", "a-plan");
  git(w, "merge", "-q", "--no-edit", "--no-ff", "side");
  assert.notEqual(commit(w, "fixed stuff").status, 0);
});

test("with no default branch to compare against, install says the check is off and how to turn it on", () => {
  const w = repo();
  git(w, "remote", "set-head", "origin", "-d");
  const r = install(w);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /off/);
  assert.match(r.stdout, /git remote set-head origin --auto/);
});

test("Slice 3: unused todo and memory files are deleted and commit-title works standalone", () => {
  assert.equal(existsSync(join(plugin, "lib", "todo.ts")), false);
  assert.equal(existsSync(join(plugin, "lib", "memory.ts")), false);
  assert.equal(existsSync(join(root, "scripts", "memory.test.ts")), false);
  const w = repo();
  const r = install(w);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /on for plan branches/);
});

test("Example 2: read-only .git/hooks with absent or stale commit-msg exits 0 silently without manual-terminal instruction", () => {
  const absent = repo();
  const absentHooks = join(absent, ".git", "hooks");
  chmodSync(absentHooks, 0o555);
  roDirs.push(absentHooks);
  const r1 = install(absent);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r1.stdout.trim(), "");
  assert.equal(r1.stderr.trim(), "");

  const stale = repo();
  const staleHooks = join(stale, ".git", "hooks");
  const staleFile = join(staleHooks, "commit-msg");
  const staleText = "#!/bin/sh\n# magnum-opus commit-title hook\n# stale\n";
  writeFileSync(staleFile, staleText, { mode: 0o755 });
  chmodSync(staleFile, 0o444);
  chmodSync(staleHooks, 0o555);
  roDirs.push(staleHooks);
  const r2 = install(stale);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stdout.trim(), "");
  assert.equal(r2.stderr.trim(), "");
  assert.equal(readFileSync(staleFile, "utf8"), staleText);
});

test("read-only .git/hooks with matching commit-msg never writes and says the check is on", () => {
  const w = repo();
  assert.equal(install(w).status, 0);
  const hooks = join(w, ".git", "hooks");
  const file = join(hooks, "commit-msg");
  chmodSync(file, 0o444);
  chmodSync(hooks, 0o555);
  roDirs.push(hooks);
  const r = install(w);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /on for plan branches/);
});
