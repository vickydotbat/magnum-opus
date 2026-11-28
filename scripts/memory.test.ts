// Checks lib/memory.ts against real repos: setup, and the push guard it installs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
const runTs = join(root, "plugins", "magnum-opus", "lib", "run-ts");
const script = join(root, "plugins", "magnum-opus", "lib", "memory.ts");
const REF = "refs/magnum-opus/memory";
const scratch = mkdtempSync(join(tmpdir(), "mo-memory."));
after(() => rmSync(scratch, { recursive: true, force: true }));

// No machine-wide config, so a global core.hooksPath or template cannot sway a test.
const emptyConfig = join(scratch, "gitconfig");
writeFileSync(emptyConfig, "");
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

type Run = { status: number; out: string };
const run = (cwd: string, cmd: string, ...args: string[]): Run => {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
  return { status: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
};
const git = (cwd: string, ...args: string[]) => run(cwd, "git", ...args);
const ok = (cwd: string, ...args: string[]) => {
  const r = git(cwd, ...args);
  assert.equal(r.status, 0, r.out);
  return r.out.trim();
};
const setup = (cwd: string) => run(cwd, runTs, script, "setup");

let n = 0;
// A clone with one commit and an empty bare remote, named origin.
function repo(): { dir: string; remote: string } {
  const base = join(scratch, String(n++));
  const dir = join(base, "clone");
  const remote = join(base, "remote.git");
  mkdirSync(base);
  ok(base, "init", "-q", "--bare", remote);
  ok(base, "init", "-q", "-b", "trunk", dir);
  ok(dir, "commit", "-q", "--allow-empty", "-m", "start");
  ok(dir, "remote", "add", "origin", remote);
  return { dir, remote };
}
const remoteRefs = (remote: string) =>
  ok(remote, "for-each-ref", "--format=%(refname)");

test("setup creates the memory ref and says --no-verify skips the guard", () => {
  const { dir } = repo();
  const r = setup(dir);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /--no-verify/);
  ok(dir, "rev-parse", "--verify", REF);
  assert.equal(ok(dir, "status", "--porcelain"), "");
});

test("a push that names the memory is refused, and the remote has no memory", () => {
  const { dir, remote } = repo();
  assert.equal(setup(dir).status, 0);
  const r = git(dir, "push", "origin", REF);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /pre-push: refused refs\/magnum-opus\/memory/);
  assert.doesNotMatch(remoteRefs(remote), /magnum-opus/);
});

test("a push that renames the memory, or pushes onto it, is refused", () => {
  const { dir, remote } = repo();
  assert.equal(setup(dir).status, 0);
  for (const spec of ["refs/magnum-opus/*:refs/x/*", "trunk:" + REF]) {
    const r = git(dir, "push", "origin", spec);
    assert.notEqual(r.status, 0, spec);
    assert.match(r.out, /pre-push: refused/, spec);
  }
  assert.equal(remoteRefs(remote), "");
});

test("git push --mirror is refused, and the remote has no memory", () => {
  const { dir, remote } = repo();
  assert.equal(setup(dir).status, 0);
  const r = git(dir, "push", "--mirror", "origin");
  assert.notEqual(r.status, 0);
  assert.match(r.out, /pre-push: refused refs\/magnum-opus\/memory/);
  assert.doesNotMatch(remoteRefs(remote), /magnum-opus/);
});

test("git push --all succeeds, and the remote has no memory", () => {
  const { dir, remote } = repo();
  assert.equal(setup(dir).status, 0);
  const r = git(dir, "push", "--all", "origin");
  assert.equal(r.status, 0, r.out);
  assert.equal(remoteRefs(remote), "refs/heads/trunk");
});

test("setup in a linked worktree guards pushes from the main clone, and back", () => {
  for (const from of ["worktree", "main"]) {
    const { dir, remote } = repo();
    const wt = join(dirname(dir), "wt");
    ok(dir, "worktree", "add", "-q", "-b", "side", wt);
    assert.equal(setup(from === "worktree" ? wt : dir).status, 0);
    const other = from === "worktree" ? dir : wt;
    const r = git(other, "push", "origin", REF);
    assert.notEqual(r.status, 0, from);
    assert.match(r.out, /pre-push: refused/, from);
    assert.doesNotMatch(remoteRefs(remote), /magnum-opus/);
  }
});

test("setup run twice succeeds both times", () => {
  const { dir } = repo();
  assert.equal(setup(dir).status, 0);
  const r = setup(dir);
  assert.equal(r.status, 0, r.out);
});

const listing = (d: string) =>
  existsSync(d)
    ? readdirSync(d).sort().map((f) =>
      f + ":" + readFileSync(join(d, f), "utf8")
    )
    : [];

test("with core.hooksPath set, setup says what to add and changes no hook file", () => {
  const { dir } = repo();
  const tool = join(dirname(dir), "tool-hooks");
  mkdirSync(tool);
  writeFileSync(join(tool, "pre-commit"), "#!/bin/sh\n");
  ok(dir, "config", "core.hooksPath", tool);
  const own = join(dir, ".git", "hooks");
  const before = [listing(tool), listing(own)];
  const r = setup(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /core\.hooksPath/);
  assert.match(r.out, /refs\/magnum-opus\//);
  assert.deepEqual([listing(tool), listing(own)], before);
  assert.notEqual(git(dir, "rev-parse", "-q", "--verify", REF).status, 0);
});

test("with a pre-push hook already there, setup says what to add and leaves it", () => {
  const { dir } = repo();
  const hook = join(dir, ".git", "hooks", "pre-push");
  writeFileSync(hook, "#!/bin/sh\necho theirs\n", { mode: 0o755 });
  const r = setup(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /pre-push hook already/);
  assert.match(r.out, /refs\/magnum-opus\//);
  assert.equal(readFileSync(hook, "utf8"), "#!/bin/sh\necho theirs\n");
});
