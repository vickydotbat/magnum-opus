// Checks hermetic's file-write guard against real repos and real processes:
// writes are refused in the main checkout, and pass in any worktree or outside
// any repository.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import {
  guard,
  tempRoots,
  type Verdict,
} from "../plugins/hermetic/lib/write-guard.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-write.")));
after(() => {
  rmSync(scratch, { recursive: true, force: true });
});
process.env.XDG_STATE_HOME = join(scratch, "state");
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
const ok = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  return (r.stdout ?? "").trim();
};

let n = 0;
// A main checkout with worktrees .worktrees/a and .worktrees/b.
function repo() {
  const top = join(scratch, `r${n++}`);
  ok(scratch, "init", "-q", "-b", "main", top);
  writeFileSync(join(top, "README.md"), "one\n");
  ok(top, "add", "-A");
  ok(top, "commit", "-q", "-m", "init");
  for (const b of ["a", "b"]) {
    ok(top, "worktree", "add", "-q", "-b", b, join(".worktrees", b));
  }
  return {
    top,
    a: join(top, ".worktrees", "a"),
    b: join(top, ".worktrees", "b"),
  };
}
// A live process that is not this one, to stand for another agent.
let s = 0;
const session = () => ({ session: `s${s++}` });
const denied = (v: Verdict, ...words: string[]) => {
  assert.equal(v.kind, "deny", JSON.stringify(v));
  const msg = (v as { message: string }).message;
  for (const w of words) {
    assert.ok(msg.includes(w), `${w} missing from: ${msg}`);
  }
  return msg;
};
const passes = (v: Verdict) => assert.equal(v.kind, "pass", JSON.stringify(v));

test("a write in the main checkout from a session with no worktree is refused", () => {
  const { top } = repo();
  denied(guard(join(top, "README.md"), session()), top, "worktree");
});

test("a write in a sibling worktree passes, even after writing in another worktree or from another session", () => {
  const { a, b } = repo();
  const me = session();
  const other = session();
  passes(guard(join(a, "x.txt"), me));
  passes(guard(join(b, "x.txt"), me));
  passes(guard(join(b, "y.txt"), other));
});

test("a write that leaves the worktree into the main checkout through ../ or a symlinked folder is refused", () => {
  const { top, a } = repo();
  const me = session();
  passes(guard(join(a, "x.txt"), me));
  symlinkSync(top, join(a, "out"));
  denied(guard(join(a, "out", "new", "file.txt"), me), top);
  denied(guard(join(a, "..", "..", "README.md"), me), top);
});

test("a write inside any worktree passes", () => {
  const { a, b } = repo();
  const me = session();
  passes(guard(join(a, "deep", "new", "file.txt"), me));
  passes(guard(join(a, "README.md"), me));
  passes(guard(join(b, "README.md"), me));
});

test("a write outside any repository passes", () => {
  repo();
  const me = session();
  passes(guard(join(scratch, "elsewhere", "notes.txt"), me));
});

test("for any path, a write passes unless it lands in the main checkout", () => {
  const { top, a } = repo();
  mkdirSync(join(a, "d"), { recursive: true });
  symlinkSync(join(top, ".worktrees", "b"), join(a, "to-b"));
  symlinkSync(scratch, join(a, "to-out"));
  symlinkSync(join(a, "d"), join(top, ".worktrees", "b", "to-a"));
  const me = session();
  const parts = [
    "a",
    "b",
    "..",
    ".",
    "d",
    "to-b",
    "to-out",
    "to-a",
    "new",
    ".worktrees",
    ".git",
  ];
  let seed = 7;
  const rand = (k: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % k;
  };
  const real = (p: string) => {
    let q = p;
    while (!existsSync(q)) q = dirname(q);
    return realpathSync(q);
  };
  const inside = (p: string, d: string) => p === d || p.startsWith(d + sep);
  const worktreesDir = join(top, ".worktrees");
  const inWorktree = (r: string) =>
    inside(r, a) || inside(r, join(worktreesDir, "b"));
  for (let i = 0; i < 300; i++) {
    const from = [top, a, worktreesDir][rand(3)] as string;
    const rel = Array.from(
      { length: 1 + rand(5) },
      () => parts[rand(parts.length)],
    );
    const path = resolve(from, ...(rel as string[]));
    const r = real(path);
    const want = inWorktree(r) || !inside(r, top);
    assert.equal(guard(path, me).kind === "pass", want, `${path} (${r})`);
  }
});

test("a repository nested inside the session's own worktree is part of it", () => {
  const { a } = repo();
  const me = session();
  passes(guard(join(a, "x.txt"), me));
  const nested = join(a, "nested");
  ok(a, "init", "-q", "-b", "main", nested);
  passes(guard(join(nested, "f.txt"), me));
  passes(guard(join(nested, "deep", "g.txt"), me));
});

test("a write into a repository's .git folder is judged as its checkout", () => {
  const { top, a } = repo();
  const me = session();
  passes(guard(join(a, "x.txt"), me));
  denied(guard(join(top, ".git", "hooks", "pre-commit"), me), top);
  denied(guard(join(top, ".git", "config"), me), top);
});

test("a worktree of the same repository nested in a worktree passes", () => {
  const { top, a } = repo();
  const me = session();
  const inner = join(a, ".claude", "worktrees", "x");
  ok(top, "worktree", "add", "-q", "-b", "x", inner);
  passes(guard(join(inner, "f.txt"), me));
});

test("Slice 4: a repo under the temp folder that the session does not work in is left alone; one outside it is not", () => {
  const own = repo();
  const fixture = repo();
  const me = session();
  passes(guard(join(own.a, "x.txt"), me, { cwd: own.a }));
  passes(guard(join(fixture.top, "README.md"), me, { cwd: own.a }));
  passes(guard(join(fixture.b, "x.txt"), me, { cwd: own.a }));
  // The same repo, with the temp folder somewhere else, is guarded.
  denied(
    guard(join(fixture.top, "README.md"), me, {
      cwd: own.a,
      tempRoots: [join(scratch, "elsewhere")],
    }),
    fixture.top,
  );
  // With no working folder given, the guard judges as before.
  denied(guard(join(fixture.top, "README.md"), me), fixture.top);
});

test("Slice 4: the temp folder is matched by real path, from TMPDIR and /tmp", () => {
  const real = join(scratch, `tmp-real${n++}`);
  mkdirSync(real);
  const link = join(scratch, `tmp-link${n++}`);
  symlinkSync(real, link);
  const roots = tempRoots({ TMPDIR: link });
  assert.ok(roots.includes(real), JSON.stringify(roots));
  assert.ok(roots.includes(realpathSync("/tmp")), JSON.stringify(roots));
  assert.ok(!roots.includes(link));
  // A fixture reached through the symlinked TMPDIR is under it.
  const own = repo();
  ok(real, "init", "-q", "-b", "main", "f");
  passes(
    guard(join(link, "f", "x.txt"), session(), {
      cwd: own.a,
      tempRoots: roots,
    }),
  );
});

test("review fix: a symlink to .git/worktrees/<name>/config.worktree is still refused as git config", () => {
  const { a } = repo();
  const link = join(a, "wt-config-link");
  symlinkSync("../../.git/worktrees/a/config.worktree", link);
  denied(guard(link, session()), "hermetic.guard");
});
