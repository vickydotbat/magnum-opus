// Checks hermetic's session-to-worktree lease against real repos and real
// processes: one live session holds a worktree, and no dead, zombie, idle,
// corrupt or git-locked-only state keeps a new session out.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type Claim,
  claim,
  IDLE_TTL_MS,
  leaseDir,
  leaseFile,
  release,
  touch,
} from "../plugins/hermetic/lib/lease.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "plugins", "hermetic");
const runTs = join(plugin, "lib", "run-ts");
const leaseTs = join(plugin, "lib", "lease.ts");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-lease.")));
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

// Every lease, in this process and in its children, lives under scratch.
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
const run = (cwd: string, cmd: string, ...args: string[]) => {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
  return { status: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
};
const ok = (cwd: string, ...args: string[]) => {
  const r = run(cwd, "git", ...args);
  assert.equal(r.status, 0, r.out);
  return r.out.trim();
};

let n = 0;
// A fresh main checkout with one worktree, .worktrees/a; returns both.
function repo(): { top: string; wt: string } {
  const top = join(scratch, `r${n++}`);
  ok(scratch, "init", "-q", "-b", "main", top);
  ok(top, "commit", "-q", "--allow-empty", "-m", "init");
  ok(top, "worktree", "add", "-q", "-b", "a", join(".worktrees", "a"));
  return { top, wt: join(top, ".worktrees", "a") };
}
const me = process.pid; // a live process every holder in these tests can name
const lockOf = (top: string, wt: string): string | null => {
  const lines = ok(top, "worktree", "list", "--porcelain").split("\n");
  const at = lines.indexOf(`worktree ${wt}`);
  for (let i = at + 1; i < lines.length && lines[i] !== ""; i++) {
    const l = lines[i] ?? "";
    if (l === "locked") return "";
    if (l.startsWith("locked ")) return l.slice(7);
  }
  return null;
};
const onDisk = (wt: string) =>
  JSON.parse(readFileSync(leaseFile(wt), "utf8")) as { session: string };
// The lease names who, and a third session is then refused, naming them.
function heldBy(wt: string, session: string) {
  assert.equal(onDisk(wt).session, session);
  const third = claim(wt, { session: "third", pid: me });
  assert.equal(third.kind, "denied", JSON.stringify(third));
  assert.equal(
    (third as Extract<Claim, { kind: "denied" }>).holder.session,
    session,
  );
}
const procStat = (pid: number) =>
  readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ");
const hasProc = existsSync("/proc/self/stat");
const sleepMs = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const stateOf = (pid: number) => {
  try {
    return procStat(pid)[0];
  } catch {
    return null; // reaped
  }
};
// A zombie: sh forks a short sleep, then becomes a long one, which never
// reaps it. Making one is setup, so it is tried a few times, each child
// killed after.
async function zombieProcess(): Promise<number | null> {
  for (let tries = 0; tries < 5; tries++) {
    const parent = spawn("sh", ["-c", "sleep 0.1 & echo $!; exec sleep 30"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    children.push(parent.pid as number);
    const pid = await new Promise<number>((done) =>
      parent.stdout.once("data", (d) => done(Number(String(d).trim())))
    );
    for (let i = 0; i < 100 && stateOf(pid) !== "Z" && stateOf(pid); i++) {
      sleepMs(20);
    }
    if (stateOf(pid) === "Z") return pid;
  }
  return null;
}

test("of sessions claiming one worktree at once, exactly one holds it, and the rest are refused until it releases", async () => {
  const { top, wt } = repo();
  const helper = join(scratch, "claim-at.ts");
  writeFileSync(
    helper,
    [
      `import process from "node:process";`,
      `import { claim } from ${JSON.stringify(leaseTs)};`,
      `const [wt, session, pid, at] = process.argv.slice(2);`,
      `while (Date.now() < Number(at)) { /* the barrier */ }`,
      `console.log(JSON.stringify(claim(wt as string, { session: session as string, pid: Number(pid) })));`,
    ].join("\n"),
  );
  const at = Date.now() + 3000;
  const outs = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      new Promise<string>((done) => {
        const c = spawn(runTs, [helper, wt, `s${i}`, String(me), String(at)], {
          env,
          stdio: ["ignore", "pipe", "inherit"],
        });
        let out = "";
        c.stdout.on("data", (d) => (out += d));
        c.on("close", () => done(out));
      })),
  );
  const results = outs.map((o) => JSON.parse(o) as Claim);
  const won = results.filter((r) => r.kind === "claimed");
  assert.equal(won.length, 1, JSON.stringify(results));
  const winner = (won[0] as Extract<Claim, { kind: "claimed" }>).lease.session;
  for (const r of results.filter((r) => r.kind !== "claimed")) {
    assert.equal(r.kind, "denied");
    assert.equal(
      (r as Extract<Claim, { kind: "denied" }>).holder.session,
      winner,
    );
  }
  heldBy(wt, winner);
  assert.equal(lockOf(top, wt)?.startsWith(`hermetic lease ${winner} `), true);
  assert.equal(release(wt, winner), true);
  assert.equal(lockOf(top, wt), null);
  assert.equal(claim(wt, { session: "next", pid: me }).kind, "claimed");
  heldBy(wt, "next");
});

test("a lease whose holder has died never blocks a new claim", () => {
  const { wt } = repo();
  const dead = spawnSync("true").pid as number;
  assert.equal(claim(wt, { session: "gone", pid: dead }).kind, "claimed");
  assert.equal(claim(wt, { session: "new", pid: me }).kind, "claimed");
  heldBy(wt, "new");
});

test(
  "a lease whose pid now belongs to another process, by start time, never blocks a new claim",
  { skip: !hasProc },
  () => {
    const { wt } = repo();
    assert.equal(claim(wt, { session: "old", pid: me }).kind, "claimed");
    const lease = JSON.parse(readFileSync(leaseFile(wt), "utf8"));
    writeFileSync(leaseFile(wt), JSON.stringify({ ...lease, start: "1" }));
    assert.equal(claim(wt, { session: "new", pid: me }).kind, "claimed");
    heldBy(wt, "new");
  },
);

test(
  "a lease held by a zombie process is evicted, even with its git lock still set",
  { skip: !hasProc },
  async () => {
    const { top, wt } = repo();
    const zombie = await zombieProcess();
    assert.ok(zombie !== null, "no zombie after five tries");
    assert.equal(claim(wt, { session: "zombie", pid: zombie }).kind, "claimed");
    assert.equal(lockOf(top, wt)?.startsWith("hermetic lease zombie "), true);
    assert.equal(claim(wt, { session: "new", pid: me }).kind, "claimed");
    heldBy(wt, "new");
    assert.equal(lockOf(top, wt)?.startsWith("hermetic lease new "), true);
  },
);

test("of claims that break one stale mutex together, exactly one holds the worktree", async () => {
  const { wt } = repo();
  const helper = join(scratch, "claim-at.ts");
  for (let round = 0; round < 5; round++) {
    rmSync(leaseFile(wt), { force: true });
    const mutex = leaseFile(wt).replace(/\.json$/, ".lock");
    mkdirSync(mutex, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    utimesSync(mutex, old, old);
    const at = Date.now() + 2500;
    const outs = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        new Promise<string>((done) => {
          const c = spawn(runTs, [
            helper,
            wt,
            `r${round}s${i}`,
            String(me),
            String(at),
          ], {
            env,
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          c.stdout.on("data", (d) => (out += d));
          c.stderr.on("data", (d) => (out += d));
          c.on("close", () => done(out));
        })),
    );
    const won = outs.filter((o) => o.startsWith('{"kind":"claimed"'));
    assert.equal(won.length, 1, outs.join("\n"));
    assert.equal(
      outs.every((o) => o.startsWith('{"kind":')),
      true,
      outs.join("\n"),
    );
  }
});

test("lease.ts unlock frees a worktree whose folder is gone", () => {
  const { top, wt } = repo();
  assert.equal(claim(wt, { session: "held", pid: me }).kind, "claimed");
  ok(top, "worktree", "remove", "-f", "-f", wt);
  const r = run(top, runTs, leaseTs, "unlock", wt);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(
    readdirSync(leaseDir()).filter((f) =>
      f.endsWith(".json") &&
      readFileSync(join(leaseDir(), f), "utf8").includes(`"${wt}"`)
    ),
    [],
  );
});

test("a live holder idle past the ten-minute TTL is evicted", () => {
  const { wt } = repo();
  assert.equal(IDLE_TTL_MS, 10 * 60 * 1000);
  const long = Date.now() - IDLE_TTL_MS - 60_000;
  assert.equal(
    claim(wt, { session: "idle", pid: me }, { now: long }).kind,
    "claimed",
  );
  assert.equal(claim(wt, { session: "new", pid: me }).kind, "claimed");
  heldBy(wt, "new");
});

test("a heartbeat keeps a live lease past the TTL its claim alone would have", () => {
  const { wt } = repo();
  const t0 = Date.now() - IDLE_TTL_MS - 5 * 60_000;
  assert.equal(
    claim(wt, { session: "busy", pid: me }, { now: t0 }).kind,
    "claimed",
  );
  assert.equal(touch(wt, "busy", { now: Date.now() - 60_000 }), true);
  const other = claim(wt, { session: "new", pid: me });
  assert.equal(other.kind, "denied", JSON.stringify(other));
  heldBy(wt, "busy");
});

test("an evicted holder's heartbeat and release touch nothing of the new holder's", () => {
  const { top, wt } = repo();
  const long = Date.now() - IDLE_TTL_MS - 60_000;
  claim(wt, { session: "old", pid: me }, { now: long });
  assert.equal(claim(wt, { session: "new", pid: me }).kind, "claimed");
  assert.equal(touch(wt, "old"), false);
  assert.equal(release(wt, "old"), false);
  heldBy(wt, "new");
  assert.equal(lockOf(top, wt)?.startsWith("hermetic lease new "), true);
});

test("a corrupt lease file heals on the next claim", () => {
  const { wt } = repo();
  mkdirSync(leaseDir(), { recursive: true });
  writeFileSync(leaseFile(wt), "{ not json");
  assert.equal(claim(wt, { session: "new", pid: me }).kind, "claimed");
  heldBy(wt, "new");
});

test("a mutex left by a crashed claim never blocks the next one", () => {
  const { wt } = repo();
  const mutex = leaseFile(wt).replace(/\.json$/, ".lock");
  mkdirSync(mutex, { recursive: true });
  const old = new Date(Date.now() - 60_000);
  utimesSync(mutex, old, old);
  assert.equal(claim(wt, { session: "new", pid: me }).kind, "claimed");
  heldBy(wt, "new");
});

test("a read-only .git skips the git lock and still claims", {
  skip: process.getuid?.() === 0,
}, () => {
  const { top, wt } = repo();
  const admin = join(top, ".git", "worktrees", "a");
  chmodSync(admin, 0o555);
  try {
    const got = claim(wt, { session: "new", pid: me });
    assert.equal(got.kind, "claimed", JSON.stringify(got));
    assert.equal((got as Extract<Claim, { kind: "claimed" }>).gitLocked, false);
  } finally {
    chmodSync(admin, 0o755);
  }
  heldBy(wt, "new");
});

test("a git lock left by a hermetic session with no lease never blocks a claim, and takes the new holder's name", () => {
  const { top, wt } = repo();
  ok(
    top,
    "worktree",
    "lock",
    "--reason",
    "hermetic lease gone (pid 1 start 1)",
    wt,
  );
  assert.equal(claim(wt, { session: "new", pid: me }).kind, "claimed");
  heldBy(wt, "new");
  assert.equal(lockOf(top, wt)?.startsWith("hermetic lease new "), true);
});

test("another tool's git lock never blocks a claim, and stays as it was", () => {
  const { top, wt } = repo();
  const theirs = "claude session x (pid 1 start 1)";
  ok(top, "worktree", "lock", "--reason", theirs, wt);
  assert.equal(claim(wt, { session: "new", pid: me }).kind, "claimed");
  heldBy(wt, "new");
  assert.equal(lockOf(top, wt), theirs);
});

test("lease.ts unlock clears a live lease and its git lock, so the next session claims cleanly", () => {
  const { top, wt } = repo();
  assert.equal(claim(wt, { session: "live", pid: me }).kind, "claimed");
  assert.equal(claim(wt, { session: "new", pid: me }).kind, "denied");
  const r = run(top, runTs, leaseTs, "unlock", join(".worktrees", "a"));
  assert.equal(r.status, 0, r.out);
  assert.equal(existsSync(leaseFile(wt)), false);
  assert.equal(lockOf(top, wt), null);
  assert.equal(claim(wt, { session: "new", pid: me }).kind, "claimed");
  heldBy(wt, "new");
});

test("a path with no worktree yet is never bound", () => {
  const { top } = repo();
  const leases = () =>
    existsSync(leaseDir()) ? readdirSync(leaseDir()).sort() : [];
  const before = leases();
  const got = claim(join(top, ".worktrees", "missing"), {
    session: "s",
    pid: me,
  });
  assert.equal(got.kind, "missing", JSON.stringify(got));
  assert.deepEqual(leases(), before);
});
