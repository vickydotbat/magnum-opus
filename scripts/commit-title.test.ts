// proves: transmute/find-the-plan
// proves: transmute/commit-the-slice
// Checks hooks/commit-title.ts rule helpers and `check` CLI in real repos:
// refuses a title outside the five forms on a plan branch, passes every other
// branch, and never touches .git/hooks.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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
import {
  forms,
  onPlanBranch,
  steer,
  titleOf,
  titleOk,
} from "../plugins/magnum-opus/hooks/commit-title.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "plugins", "magnum-opus");
const runTs = join(plugin, "lib", "run-ts");
const script = join(plugin, "hooks", "commit-title.ts");
const dirs: string[] = [];
after(() => {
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
const checkMsg = (cwd: string, message: string) => {
  const f = join(cwd, "..", "msg");
  writeFileSync(f, message);
  return run(cwd, runTs, script, "check", f);
};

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
  return w;
}

test("on a plan branch, fixed stuff exits 1 with the five forms and leaves .git/hooks untouched", () => {
  const w = planRepo();
  const r = checkMsg(w, "fixed stuff\n");
  assert.equal(r.status, 1);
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
  assert.equal(existsSync(join(w, ".git", "hooks", "commit-msg")), false);
});

test("on a plan branch, all five valid forms exit 0 and pass titleOk", () => {
  const w = planRepo();
  assert.equal(onPlanBranch(w), true);
  assert.equal(forms.length, 5);
  for (
    const t of [
      "Plan: another purpose",
      "Fix: empty input crashes the parser",
      "Slice 1 of 2: a user sees a thing",
      "Red 1 of 3: add failing test",
      "Red 2 of 2: x",
      "Pivot: the second slice goes",
      "Slice 2 of 2: a user sees another",
    ]
  ) {
    assert.equal(titleOk(t), true, t);
    const r = checkMsg(w, `${t}\n`);
    assert.equal(r.status, 0, t + ": " + r.stderr);
  }
});

test("invalid forms and out-of-range Slice/Red numbers fail titleOk and exit 1", () => {
  const w = planRepo();
  for (
    const t of [
      "Red 4 of 3: x",
      "Red 0 of 2: x",
      "Red 3 of 2: x",
      "Red 1 of 2:",
      "Red 1 of 2:  ",
      "Slice 3 of 2: too far",
      "Slice 0 of 2: none",
      "Pivot:",
      "Fix:  ",
      "plan: lower case",
    ]
  ) {
    assert.equal(titleOk(t), false, t);
    const r = checkMsg(w, `${t}\n`);
    assert.equal(r.status, 1, t);
    assert.match(r.stderr, /Plan: /);
  }
  assert.match(steer("bad"), /commit-title: "bad"/);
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
    assert.equal(titleOk(t), true, t);
    assert.equal(checkMsg(w, `${t}\n`).status, 0, t);
  }
});

test("comment lines and blank lines before the title are skipped", () => {
  const w = planRepo();
  assert.equal(titleOf("# a comment\n\nfixed stuff\n"), "fixed stuff");
  assert.equal(checkMsg(w, "# a comment\n\nfixed stuff\n").status, 1);
  assert.equal(checkMsg(w, "# a comment\n\nFix: the thing\n").status, 0);
});

test("on a branch with no Plan commit, any title passes and onPlanBranch is false", () => {
  const w = repo();
  git(w, "switch", "-q", "-c", "not-a-plan");
  assert.equal(onPlanBranch(w), false);
  assert.equal(checkMsg(w, "fixed stuff\n").status, 0);
  assert.equal(checkMsg(w, "Red 4 of 3: x\n").status, 0);
  git(w, "commit", "-q", "--allow-empty", "-m", "more");
  git(w, "commit", "-q", "--allow-empty", "-m", "Plan: late, so not a plan");
  assert.equal(onPlanBranch(w), false);
  assert.equal(checkMsg(w, "fixed stuff again\n").status, 0);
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
  assert.equal(onPlanBranch(w), true);
  assert.equal(checkMsg(w, "fixed stuff\n").status, 1);
});

test("commit-title.ts install exits 2 with usage and writes no hook", () => {
  const w = repo();
  const r = run(w, runTs, script, "install");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^usage:/);
  assert.doesNotMatch(r.stdout + r.stderr, /title check is off/);
  assert.equal(existsSync(join(w, ".git", "hooks", "commit-msg")), false);
});

test("transmute skill, AGENTS.md, and red-first eval do not reference commit-title.ts install", () => {
  const transmuteSkill = readFileSync(
    join(plugin, "skills", "transmute", "SKILL.md"),
    "utf8",
  );
  assert.doesNotMatch(transmuteSkill, /commit-title\.ts install/);
  assert.doesNotMatch(transmuteSkill, /commit-msg hook/);

  const agentsMd = readFileSync(join(root, "AGENTS.md"), "utf8");
  assert.doesNotMatch(agentsMd, /commit-title\.ts install/);
  assert.doesNotMatch(agentsMd, /commit-msg hook/);
  assert.match(agentsMd, /scripts\/commit-title-pretool\.test\.ts/);

  assert.equal(
    existsSync(
      join(
        plugin,
        "evals",
        "transmute",
        "red-first",
        "graders",
        "title-check-on.md",
      ),
    ),
    false,
  );
});
