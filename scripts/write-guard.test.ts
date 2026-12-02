// Checks hermetic's file-write guard against real repos and real processes: a
// session writes only inside the one worktree it holds, and never in the main
// checkout or in a worktree another live session holds.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  claim,
  heartbeat,
  IDLE_TTL_MS,
  leaseDir,
} from "../plugins/hermetic/lib/lease.ts";
import {
  guard,
  tempRoots,
  type Verdict,
} from "../plugins/hermetic/lib/write-guard.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-write.")));
const children: number[] = [];
after(() => {
  for (const pid of children) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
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
function otherAgent(): number {
  const c = spawn("sleep", ["120"], { stdio: "ignore" });
  children.push(c.pid as number);
  return c.pid as number;
}
let s = 0;
const session = () => ({ session: `s${s++}`, pid: process.pid });
const denied = (v: Verdict, ...words: string[]) => {
  assert.equal(v.kind, "deny", JSON.stringify(v));
  const msg = (v as { message: string }).message;
  for (const w of words) {
    assert.ok(msg.includes(w), `${w} missing from: ${msg}`);
  }
  return msg;
};
const passes = (v: Verdict) => assert.equal(v.kind, "pass", JSON.stringify(v));
const leasesOf = (name: string) =>
  heartbeat({ session: name, pid: process.pid });

test("a write in the main checkout from a session with no worktree is refused", () => {
  const { top } = repo();
  denied(guard(join(top, "README.md"), session()), top, "worktree");
});

test("a write in a sibling worktree is refused, naming the session's own worktree", () => {
  const { a, b } = repo();
  const me = session();
  passes(guard(join(a, "x.txt"), me));
  denied(guard(join(b, "x.txt"), me), a, "lease.ts unlock");
});

test("a write that leaves the worktree through ../ or a symlinked folder is refused", () => {
  const { a, b } = repo();
  const me = session();
  passes(guard(join(a, "x.txt"), me));
  symlinkSync(b, join(a, "out"));
  denied(guard(join(a, "out", "new", "file.txt"), me), a);
  denied(guard(a + sep + join("..", "b", "y.txt"), me), a);
});

test("a write in a worktree another live session holds is refused, naming that session, its pid and the unlock command", () => {
  const { b } = repo();
  const pid = otherAgent();
  assert.equal(claim(b, { session: "other-session", pid }).kind, "claimed");
  denied(
    guard(join(b, "x.txt"), session()),
    "other-session",
    String(pid),
    "lease.ts unlock",
    b,
  );
});

test("a write inside the session's own worktree passes and binds the session to it", () => {
  const { a, b } = repo();
  const me = session();
  passes(guard(join(a, "deep", "new", "file.txt"), me));
  assert.deepEqual(leasesOf(me.session).map((l) => l.worktree), [a]);
  passes(guard(join(a, "README.md"), me));
  denied(guard(join(b, "README.md"), me), a);
});

test("a write outside any repository passes and binds nothing", () => {
  repo();
  const me = session();
  passes(guard(join(scratch, "elsewhere", "notes.txt"), me));
  assert.deepEqual(leasesOf(me.session), []);
});

test("for any path, a write passes exactly when it stays in the session's own worktree or leaves the repository", () => {
  const { top, a } = repo();
  mkdirSync(join(a, "d"), { recursive: true });
  symlinkSync(join(top, ".worktrees", "b"), join(a, "to-b"));
  symlinkSync(scratch, join(a, "to-out"));
  symlinkSync(join(a, "d"), join(top, ".worktrees", "b", "to-a"));
  const me = session();
  passes(guard(join(a, "x"), me));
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
  for (let i = 0; i < 300; i++) {
    const from = [top, a, join(top, ".worktrees")][rand(3)] as string;
    const rel = Array.from(
      { length: 1 + rand(5) },
      () => parts[rand(parts.length)],
    );
    const path = resolve(from, ...(rel as string[]));
    const r = real(path);
    const want = inside(r, a) || !inside(r, top);
    assert.equal(guard(path, me).kind === "pass", want, `${path} (${r})`);
  }
});

test("a session whose worktree is gone is no longer bound to it", () => {
  const { top, a, b } = repo();
  const me = session();
  passes(guard(join(a, "x"), me));
  ok(top, "worktree", "remove", "-f", "-f", a); // past the lock, as a person can
  passes(guard(join(b, "x"), me));
  assert.deepEqual(leasesOf(me.session).map((l) => l.worktree), [b]);
});

test("a session never holds two worktrees, even once its first lease went idle", () => {
  const { a, b } = repo();
  const me = session();
  const t0 = Date.now();
  passes(guard(join(a, "x"), me, { now: t0 }));
  denied(guard(join(b, "x"), me, { now: t0 + IDLE_TTL_MS + 60_000 }), a);
  assert.equal(readdirSync(leaseDir()).length > 0, true);
  assert.deepEqual(leasesOf(me.session).map((l) => l.worktree), [a]);
});

test("two sessions sharing a PID cannot write into each other's worktree", () => {
  const { b } = repo();
  const pid = otherAgent();
  assert.equal(claim(b, { session: "first", pid }).kind, "claimed");
  denied(guard(join(b, "x"), { session: "second", pid }), "first");
});

test("a session holds one worktree per repository", () => {
  const one = repo();
  const two = repo();
  const me = session();
  passes(guard(join(one.a, "x"), me));
  passes(guard(join(two.b, "x"), me));
  denied(guard(join(two.a, "x"), me), two.b);
});

test("a resumed session keeps its worktree under its new process", () => {
  const { a } = repo();
  const old = otherAgent();
  assert.equal(claim(a, { session: "resumed", pid: old }).kind, "claimed");
  passes(guard(join(a, "x"), { session: "resumed", pid: process.pid }));
  process.kill(old, "SIGKILL");
  spawnSync("sleep", ["0.2"]);
  assert.equal(
    claim(a, { session: "intruder", pid: process.pid }).kind,
    "denied",
  );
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

test("a worktree of the same repository nested in the session's own, held by another live session, is refused", () => {
  const { top, a } = repo();
  const me = session();
  passes(guard(join(a, "x.txt"), me));
  const inner = join(a, ".claude", "worktrees", "x");
  ok(top, "worktree", "add", "-q", "-b", "x", inner);
  const pid = otherAgent();
  assert.equal(claim(inner, { session: "holder", pid }).kind, "claimed");
  denied(guard(join(inner, "f.txt"), me), "holder");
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

test("Slice 4: a temp repo another live session holds is still refused", () => {
  const own = repo();
  const fixture = repo();
  const pid = otherAgent();
  assert.equal(
    claim(fixture.b, { session: "other-session", pid }).kind,
    "claimed",
  );
  denied(
    guard(join(fixture.b, "x.txt"), session(), { cwd: own.a }),
    "other-session",
  );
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
