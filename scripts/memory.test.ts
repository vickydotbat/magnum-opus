// Checks lib/memory.ts against real repos: setup, the push guard it installs,
// notes shared between worktrees, and the to-do list on top.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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
import {
  append,
  gitIn,
  GUARD_LINES,
  read,
  update,
} from "../plugins/magnum-opus/lib/memory.ts";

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
// Appends "<who> 1" to "<who> 5" to the notes file, one process per append.
const writer = (dir: string, who: string) =>
  new Promise<number>((done) => {
    const loop =
      'for i in 1 2 3 4 5; do "$0" "$1" append notes "$2 $i" || exit 1; done';
    spawn("sh", ["-c", loop, runTs, script, who], {
      cwd: dir,
      env,
      stdio: "inherit",
    }).on("exit", (code) => done(code ?? 1));
  });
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

const mem = (cwd: string, ...args: string[]) =>
  run(cwd, runTs, script, ...args);

test("a note written in one worktree reads back in another, and git status stays clean", () => {
  const { dir } = repo();
  const wt = join(dirname(dir), "wt");
  ok(dir, "worktree", "add", "-q", "-b", "side", wt);
  assert.equal(setup(dir).status, 0);
  const w = mem(wt, "append", "notes", "the parser needs a fuzz test");
  assert.equal(w.status, 0, w.out);
  const r = mem(dir, "read", "notes");
  assert.equal(r.status, 0, r.out);
  assert.equal(r.out, "the parser needs a fuzz test\n");
  assert.equal(ok(wt, "status", "--porcelain"), "");
  assert.equal(ok(dir, "status", "--porcelain"), "");
});

test("a note outlives the worktree that wrote it", () => {
  const { dir } = repo();
  const wt = join(dirname(dir), "wt");
  ok(dir, "worktree", "add", "-q", "-b", "side", wt);
  assert.equal(setup(wt).status, 0);
  assert.equal(mem(wt, "append", "notes", "from the worktree").status, 0);
  ok(dir, "worktree", "remove", wt);
  assert.equal(mem(dir, "read", "notes").out, "from the worktree\n");
});

test("before setup, a read or a write says to run setup", () => {
  const { dir } = repo();
  for (const args of [["read", "notes"], ["append", "notes", "x"]]) {
    const r = mem(dir, ...args);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /run setup first/);
  }
});

test("a name that is a path is refused", () => {
  const { dir } = repo();
  assert.equal(setup(dir).status, 0);
  for (const name of ["a/b", "../x", ".hidden", ""]) {
    assert.notEqual(mem(dir, "append", name, "x").status, 0, name);
  }
});

test("a write that loses a race starts over on the new tip and keeps both", () => {
  const { dir } = repo();
  assert.equal(setup(dir).status, 0);
  const g = gitIn(dir, env);
  let raced = false;
  update(g, "notes", (text) => {
    // Another writer lands between this read and this ref update, once.
    if (!raced) {
      raced = true;
      append(g, "notes", "theirs");
    }
    return text + "mine\n";
  });
  assert.equal(read(g, "notes"), "theirs\nmine\n");
});

test("two writers at once both keep their lines", async () => {
  const { dir } = repo();
  assert.equal(setup(dir).status, 0);
  assert.deepEqual(await Promise.all([writer(dir, "a"), writer(dir, "b")]), [
    0,
    0,
  ]);
  const lines = read(gitIn(dir, env), "notes").trim().split("\n").sort();
  assert.deepEqual(lines, [
    "a 1",
    "a 2",
    "a 3",
    "a 4",
    "a 5",
    "b 1",
    "b 2",
    "b 3",
    "b 4",
    "b 5",
  ]);
});

const todo = (cwd: string, ...args: string[]) =>
  run(
    cwd,
    runTs,
    join(root, "plugins", "magnum-opus", "lib", "todo.ts"),
    ...args,
  );

test("a to-do added in one worktree lists in another until it is done", () => {
  const { dir } = repo();
  const wt = join(dirname(dir), "wt");
  ok(dir, "worktree", "add", "-q", "-b", "side", wt);
  assert.equal(setup(dir).status, 0);
  const a = todo(wt, "add", "fix", "bug");
  assert.equal(a.status, 0, a.out);
  assert.equal(a.out, "added 1\n");
  assert.equal(todo(dir, "list").out, "1 fix bug\n");
  const d = todo(dir, "done", "1");
  assert.equal(d.status, 0, d.out);
  assert.equal(todo(wt, "list").out, "");
  assert.equal(ok(dir, "status", "--porcelain"), "");
});

test("a to-do keeps its number after another is done, and numbers are never reused", () => {
  const { dir } = repo();
  assert.equal(setup(dir).status, 0);
  for (const t of ["one", "two", "three"]) {
    assert.equal(todo(dir, "add", t).status, 0);
  }
  assert.equal(todo(dir, "done", "3").status, 0);
  assert.equal(todo(dir, "done", "1").status, 0);
  assert.equal(todo(dir, "add", "four").out, "added 4\n");
  assert.equal(todo(dir, "list").out, "2 two\n4 four\n");
});

test("done on a number with no open to-do is refused and changes nothing", () => {
  const { dir } = repo();
  assert.equal(setup(dir).status, 0);
  assert.equal(todo(dir, "add", "one").status, 0);
  assert.equal(todo(dir, "done", "1").status, 0);
  const before = ok(dir, "rev-parse", REF);
  for (const n of ["1", "9"]) {
    const r = todo(dir, "done", n);
    assert.notEqual(r.status, 0, n);
    assert.match(r.out, /no open to-do numbered/);
  }
  assert.equal(ok(dir, "rev-parse", REF), before);
});

test("a push of the memory's history by hash, under any name, is refused", () => {
  const { dir, remote } = repo();
  assert.equal(setup(dir).status, 0);
  assert.equal(mem(dir, "append", "notes", "secret").status, 0);
  const first = ok(dir, "rev-list", "--max-parents=0", REF);
  for (const sha of [ok(dir, "rev-parse", REF), first]) {
    const r = git(dir, "push", "origin", sha + ":refs/heads/leak");
    assert.notEqual(r.status, 0, sha);
    assert.match(r.out, /pre-push: refused/, sha);
  }
  assert.equal(remoteRefs(remote), "");
});

test("a note over a megabyte reads back whole, and a write keeps all of it", () => {
  const { dir } = repo();
  assert.equal(setup(dir).status, 0);
  const g = gitIn(dir, env);
  const line = "x".repeat(700_000);
  append(g, "big", line);
  append(g, "big", line);
  assert.equal(read(g, "big").length, 2 * (line.length + 1));
});

test("a hook holding pasted guard lines is the person's: setup keeps it and starts the memory", () => {
  const { dir } = repo();
  const hook = join(dir, ".git", "hooks", "pre-push");
  const theirs = "#!/bin/sh\n" + GUARD_LINES + "echo mine\n";
  writeFileSync(hook, theirs, { mode: 0o755 });
  const r = setup(dir);
  assert.equal(r.status, 0, r.out);
  assert.equal(readFileSync(hook, "utf8"), theirs);
  ok(dir, "rev-parse", "--verify", REF);
  assert.notEqual(git(dir, "push", "origin", REF).status, 0);
});

test("after the lines are pasted into a tool's hook, setup starts the memory", () => {
  for (const path of ["absolute", "relative"]) {
    const { dir, remote } = repo();
    const tool = join(dir, "tool-hooks");
    mkdirSync(tool);
    ok(
      dir,
      "config",
      "core.hooksPath",
      path === "absolute" ? tool : "tool-hooks",
    );
    assert.notEqual(setup(dir).status, 0, path);
    const hook = join(tool, "pre-push");
    const theirs = "#!/bin/sh -e\n" + GUARD_LINES;
    writeFileSync(hook, theirs, { mode: 0o755 });
    const r = setup(dir);
    assert.equal(r.status, 0, path + ": " + r.out);
    assert.equal(readFileSync(hook, "utf8"), theirs, path);
    assert.deepEqual(readdirSync(tool), ["pre-push"], path);
    assert.equal(todo(dir, "add", "works").status, 0, path);
    assert.notEqual(git(dir, "push", "origin", REF).status, 0, path);
    assert.doesNotMatch(remoteRefs(remote), /magnum-opus/);
  }
});

test("the pasted lines let a push through under sh -e when there is no memory yet", () => {
  const { dir, remote } = repo();
  const tool = join(dirname(dir), "tool-hooks");
  mkdirSync(tool);
  ok(dir, "config", "core.hooksPath", tool);
  writeFileSync(join(tool, "pre-push"), "#!/bin/sh -e\n" + GUARD_LINES, {
    mode: 0o755,
  });
  const r = git(dir, "push", "origin", "trunk");
  assert.equal(r.status, 0, r.out);
  assert.equal(remoteRefs(remote), "refs/heads/trunk");
});

test("an annotated tag pushes, and the memory's tree pushed as a tag is refused", () => {
  const { dir, remote } = repo();
  assert.equal(setup(dir).status, 0);
  assert.equal(mem(dir, "append", "notes", "secret").status, 0);
  ok(dir, "tag", "-a", "v1", "-m", "release");
  const t = git(dir, "push", "origin", "v1");
  assert.equal(t.status, 0, t.out);
  const tree = ok(dir, "rev-parse", REF + "^{tree}");
  const r = git(dir, "push", "origin", tree + ":refs/tags/leak");
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /pre-push: refused/);
  assert.equal(remoteRefs(remote), "refs/tags/v1");
});

test("the lines setup says to add guard a tool's hook and leave it the input", () => {
  const { dir, remote } = repo();
  const tool = join(dirname(dir), "tool-hooks");
  mkdirSync(tool);
  ok(dir, "config", "core.hooksPath", tool);
  const seen = join(dirname(dir), "seen");
  writeFileSync(
    join(tool, "pre-push"),
    "#!/bin/sh\n" + GUARD_LINES + 'printf "%s\\n" "$mo_refs" > ' +
      JSON.stringify(seen) + "\n",
    { mode: 0o755 },
  );
  // A memory of its own history, as setup would make, without running setup.
  const empty = ok(dir, "mktree");
  ok(dir, "update-ref", REF, ok(dir, "commit-tree", empty, "-m", "memory"));
  assert.notEqual(git(dir, "push", "origin", REF).status, 0);
  const r = git(dir, "push", "origin", "trunk");
  assert.equal(r.status, 0, r.out);
  assert.match(
    readFileSync(seen, "utf8"),
    /^refs\/heads\/trunk [0-9a-f]+ refs\/heads\/trunk /,
  );
  assert.doesNotMatch(remoteRefs(remote), /magnum-opus/);
});

// Five tries can run out when many writers collide, so with four this checks
// what compare-and-swap promises: no write is lost without a word.
test("four writers at once: every write that succeeds is kept, and the rest say so", async () => {
  const { dir } = repo();
  assert.equal(setup(dir).status, 0);
  const loop = "for i in 1 2 3 4 5; do\n" +
    '  if out=$("$0" "$1" append notes "$2 $i" 2>&1); then echo "ok $2 $i"\n' +
    '  else case $out in *"another writer kept changing"*) echo "busy $2 $i" ;;\n' +
    '    *) echo "bad $2 $i: $out" ;; esac; fi\n' +
    "done";
  const outs = await Promise.all(
    ["a", "b", "c", "d"].map((who) =>
      new Promise<string>((done) => {
        let text = "";
        const p = spawn("sh", ["-c", loop, runTs, script, who], {
          cwd: dir,
          env,
        });
        p.stdout.on("data", (d) => (text += d));
        p.on("exit", () => done(text));
      })
    ),
  );
  const results = outs.join("").trim().split("\n");
  assert.equal(results.length, 20, results.join("\n"));
  assert.deepEqual(results.filter((l) => l.startsWith("bad")), []);
  const kept = results.filter((l) => l.startsWith("ok ")).map((l) =>
    l.slice(3)
  );
  const lines = read(gitIn(dir, env), "notes").trim().split("\n");
  assert.deepEqual(lines.sort(), kept.sort());
});

test("a hook with only the guard's comment, or a pasted guard git cannot run, is refused", () => {
  for (
    const [body, mode] of [
      ["#!/bin/sh\n# magnum-opus memory guard: just a comment\n", 0o755],
      ["#!/bin/sh\n" + GUARD_LINES, 0o644],
    ] as const
  ) {
    const { dir } = repo();
    const hook = join(dir, ".git", "hooks", "pre-push");
    writeFileSync(hook, body, { mode });
    const r = setup(dir);
    assert.notEqual(r.status, 0, r.out);
    assert.equal(readFileSync(hook, "utf8"), body);
    assert.notEqual(git(dir, "rev-parse", "-q", "--verify", REF).status, 0);
  }
});
