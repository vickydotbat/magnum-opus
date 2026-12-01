// The session-to-worktree lease behind hermetic's guards, for any coding
// agent: one live session holds a worktree at a time. A lease is a file in one
// shared state folder, ${XDG_STATE_HOME}/hermetic/leases, so every coding agent
// on the machine sees every other's, even where .git is read-only.
//
// A holder is live only while all of these hold:
// - its process exists;
// - where /proc shows it, the process is not a zombie (Z) or dead (X), and it
//   started at the time the lease recorded, so a reused pid is not the holder;
// - its lease was refreshed within IDLE_TTL_MS.
// Any other lease, and a file that is not a lease, gives way to the next claim.
//
// A claim also locks the worktree in git, with a reason naming the holder, so
// git worktree prune and remove leave it alone. The git lock is advisory: it
// never stops a claim, a failed one never fails a claim, and a lock another
// tool set stays as it was.
//
// lease.ts unlock <worktree> removes the lease and the git lock at once, for a
// person who wants a worktree back from a session still open elsewhere.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

export const IDLE_TTL_MS = 10 * 60 * 1000;
// A claim stops by this long after it starts, inside a hook's own timeout.
const BUDGET_MS = 5000;
// The mutex guards a few file reads and writes and never a subprocess, so one
// older than this was left by a claim that crashed. Breaking it can race a
// second breaker; that needs a crash and two claims inside one moment, and the
// threshold sits far above the time the guarded work takes.
const MUTEX_STALE_MS = 3000;

export type Lease = {
  session: string;
  pid: number;
  start: string | null;
  updated: number;
  worktree: string;
};
export type Holder = { session: string; pid: number };
export type Options = { now?: number; deadline?: number };
export type Claim =
  | { kind: "claimed"; lease: Lease; gitLocked: boolean }
  | { kind: "denied"; holder: Lease }
  | { kind: "missing" };

export function leaseDir(): string {
  const base = process.env.XDG_STATE_HOME ||
    join(homedir(), ".local", "state");
  return join(base, "hermetic", "leases");
}

// top is the worktree's real top folder, as top() returns it.
export function leaseFile(top: string): string {
  const key = createHash("sha256").update(top).digest("hex");
  return join(leaseDir(), key + ".json");
}

export const lockReason = (l: Lease) =>
  `hermetic lease ${l.session} (pid ${l.pid} start ${l.start ?? "?"})`;

function git(cwd: string, deadline: number, ...args: string[]) {
  const r = spawnSync("git", ["--no-optional-locks", ...args], {
    cwd,
    encoding: "utf8",
    timeout: Math.max(1, Math.min(2000, deadline - Date.now())),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
}

// The real top folder of the worktree that holds path, or null when there is
// none yet, so a session is never bound to a worktree that failed to appear.
function top(path: string, deadline: number): string | null {
  if (!existsSync(path)) return null;
  const r = git(path, deadline, "rev-parse", "--show-toplevel");
  if (!r.ok || !r.out) return null;
  try {
    return realpathSync(r.out);
  } catch {
    return null;
  }
}

// The fields of /proc/<pid>/stat after the command name: state is [0], the
// start time [19]. Null where /proc does not show the process.
function procStat(pid: number): string[] | null {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "")
      .split(" ");
  } catch {
    return null;
  }
}
const hasProc = () => existsSync("/proc/self/stat");

function alive(l: Lease, now: number): boolean {
  if (now - l.updated > IDLE_TTL_MS) return false;
  try {
    process.kill(l.pid, 0);
  } catch (e) {
    if ((e as { code?: string }).code !== "EPERM") return false;
  }
  const stat = procStat(l.pid);
  if (!stat) return !hasProc(); // gone since the signal, or no /proc to read
  if (stat[0] === "Z" || stat[0] === "X") return false;
  return l.start === null || stat[19] === l.start;
}

function readLease(file: string): Lease | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null; // missing, unreadable or corrupt: no one holds it
  }
  const l = raw as Partial<Lease> | null;
  if (
    !l || typeof l.session !== "string" || typeof l.pid !== "number" ||
    !Number.isInteger(l.pid) || l.pid <= 0 ||
    typeof l.updated !== "number" || typeof l.worktree !== "string" ||
    (l.start !== null && typeof l.start !== "string")
  ) return null;
  return l as Lease;
}

function writeLease(file: string, l: Lease, fresh: boolean) {
  const body = JSON.stringify(l) + "\n";
  if (fresh) {
    // O_EXCL: a file someone else made first is never overwritten.
    const fd = openSync(file, "wx", 0o600);
    try {
      writeSync(fd, body);
    } finally {
      closeSync(fd);
    }
    return;
  }
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, body);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

const pause = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function withMutex<T>(file: string, deadline: number, fn: () => T): T {
  const mutex = file.replace(/\.json$/, ".lock");
  for (;;) {
    try {
      mkdirSync(mutex);
      break;
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "ENOENT") {
        mkdirSync(dirname(mutex), { recursive: true, mode: 0o700 });
        continue;
      }
      if (code !== "EEXIST") throw e;
    }
    let age = 0;
    try {
      age = Date.now() - statSync(mutex).mtimeMs;
    } catch {
      continue; // released while we looked
    }
    // Never wait past the deadline: a wedged mutex must not wedge the agent.
    if (age > MUTEX_STALE_MS || Date.now() >= deadline) {
      try {
        rmdirSync(mutex);
      } catch {
        // another claim broke it first
      }
      continue;
    }
    pause(10);
  }
  try {
    return fn();
  } finally {
    try {
      rmdirSync(mutex);
    } catch {
      // broken by a claim that judged it stale
    }
  }
}

// The worktree's git lock reason: "" for a lock with none, null for no lock.
function gitLock(t: string, deadline: number): string | null {
  const lines = git(t, deadline, "worktree", "list", "--porcelain").out.split(
    "\n",
  );
  const at = lines.indexOf(`worktree ${t}`);
  if (at < 0) return null;
  for (let i = at + 1; i < lines.length && lines[i] !== ""; i++) {
    const l = lines[i] ?? "";
    if (l === "locked") return "";
    if (l.startsWith("locked ")) return l.slice(7);
  }
  return null;
}

const ours = (reason: string | null) =>
  reason !== null && reason.startsWith("hermetic lease ");

function relock(t: string, l: Lease, deadline: number): boolean {
  const want = lockReason(l);
  const cur = gitLock(t, deadline);
  if (cur === want) return true;
  if (cur !== null) {
    if (!ours(cur)) return false; // another tool's lock stays
    if (!git(t, deadline, "worktree", "unlock", t).ok) return false;
  }
  return git(t, deadline, "worktree", "lock", "--reason", want, t).ok;
}

export function claim(
  worktree: string,
  holder: Holder,
  opts: Options = {},
): Claim {
  const deadline = opts.deadline ?? Date.now() + BUDGET_MS;
  const t = top(worktree, deadline);
  if (!t) return { kind: "missing" };
  const now = opts.now ?? Date.now();
  const file = leaseFile(t);
  const stat = procStat(holder.pid);
  const mine: Lease = {
    session: holder.session,
    pid: holder.pid,
    start: stat?.[19] ?? null,
    updated: now,
    worktree: t,
  };
  const held = withMutex(file, deadline, () => {
    const cur = readLease(file);
    if (cur && cur.session !== holder.session && alive(cur, now)) return cur;
    writeLease(file, mine, !existsSync(file));
    return null;
  });
  if (held) return { kind: "denied", holder: held };
  return { kind: "claimed", lease: mine, gitLocked: relock(t, mine, deadline) };
}

// The heartbeat: refreshes the session's own lease, and nothing else.
export function touch(
  worktree: string,
  session: string,
  opts: Options = {},
): boolean {
  const deadline = opts.deadline ?? Date.now() + BUDGET_MS;
  const t = top(worktree, deadline);
  if (!t) return false;
  const file = leaseFile(t);
  return withMutex(file, deadline, () => {
    const cur = readLease(file);
    if (!cur || cur.session !== session) return false;
    writeLease(file, { ...cur, updated: opts.now ?? Date.now() }, false);
    return true;
  });
}

// Ends the session's own lease and its git lock; another holder's stay.
export function release(
  worktree: string,
  session: string,
  opts: Options = {},
): boolean {
  const deadline = opts.deadline ?? Date.now() + BUDGET_MS;
  const t = top(worktree, deadline);
  if (!t) return false;
  const file = leaseFile(t);
  const gone = withMutex(file, deadline, () => {
    const cur = readLease(file);
    if (!cur || cur.session !== session) return null;
    unlinkSync(file);
    return cur;
  });
  if (!gone) return false;
  if (gitLock(t, deadline) === lockReason(gone)) {
    git(t, deadline, "worktree", "unlock", t);
  }
  return true;
}

// Takes a worktree back from whoever holds it: removes the lease and runs git
// worktree unlock, so the next session claims it cleanly.
export function unlock(
  worktree: string,
  opts: Options = {},
): { removed: boolean; gitUnlocked: boolean } | null {
  const deadline = opts.deadline ?? Date.now() + BUDGET_MS;
  const t = top(worktree, deadline);
  if (!t) return null;
  const file = leaseFile(t);
  const removed = withMutex(file, deadline, () => {
    try {
      unlinkSync(file);
      return true;
    } catch {
      return false;
    }
  });
  const gitUnlocked = gitLock(t, deadline) !== null &&
    git(t, deadline, "worktree", "unlock", t).ok;
  return { removed, gitUnlocked };
}

if (import.meta.main ?? process.argv[1]?.endsWith("lease.ts")) {
  const [cmd, path] = process.argv.slice(2);
  if (cmd !== "unlock" || !path) {
    console.error("usage: lease.ts unlock <worktree>");
    process.exit(2);
  }
  const done = unlock(resolve(path));
  if (!done) {
    console.error(
      `hermetic: ${path} is not a worktree, so nothing was unlocked.`,
    );
    process.exit(1);
  }
  console.log(
    `hermetic: ${path} is unlocked${
      done.removed ? "; its lease is gone" : ""
    }, and the next session can claim it.`,
  );
}
