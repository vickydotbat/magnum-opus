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
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

export const IDLE_TTL_MS = 10 * 60 * 1000;
// A claim stops by this long after it starts, inside a hook's own timeout.
const BUDGET_MS = 5000;
// The mutex guards a few file reads and writes and never a subprocess, so one
// with no owner that is older than this was left by a claim that crashed.
const MUTEX_STALE_MS = 3000;

export type Lease = {
  session: string;
  pid: number;
  start: string | null;
  updated: number;
  worktree: string;
  // The repository's real git common folder: a session holds one worktree
  // per repository.
  repo: string;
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

// The worktree a branch-change rewrite last made for a session, so a later
// refusal in that repository's main checkout can name it. Kept beside the
// leases, and dropped with them when the session ends.
const madeFile = (session: string) =>
  join(
    dirname(leaseDir()),
    "made",
    createHash("sha256").update(session).digest("hex"),
  );
export function noteMade(session: string, worktree: string): void {
  const f = madeFile(session);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, worktree);
}
export function lastMade(session: string): string | null {
  try {
    return readFileSync(madeFile(session), "utf8") || null;
  } catch {
    return null;
  }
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

// The real top folder of the worktree that holds path, and its repository's
// real git common folder, or null when there is none yet, so a session is
// never bound to a worktree that failed to appear.
function where(
  path: string,
  deadline: number,
): { top: string; repo: string } | null {
  if (!existsSync(path)) return null;
  const r = git(
    path,
    deadline,
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
  );
  const [t, c] = r.out.split("\n");
  if (!r.ok || !t || !c) return null;
  try {
    return { top: realpathSync(t), repo: realpathSync(c) };
  } catch {
    return null;
  }
}
const top = (path: string, deadline: number) =>
  where(path, deadline)?.top ?? null;

// The pid of the coding agent that runs this hook: the nearest ancestor that
// is not a shell, since an agent may run a hook through sh -c. Where /proc does
// not show the chain, the parent.
export function agentPid(): number {
  let pid = process.ppid;
  for (let i = 0; i < 16; i++) {
    let comm = "";
    try {
      comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    } catch {
      return pid;
    }
    if (!SHELLS.includes(comm)) return pid;
    const up = Number(procStat(pid)?.[1]);
    if (!Number.isInteger(up) || up <= 1) return pid;
    pid = up;
  }
  return pid;
}
const SHELLS = ["sh", "bash", "dash", "zsh", "ash", "ksh", "mksh", "busybox"];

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

export function alive(l: Lease, now = Date.now()): boolean {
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
    typeof l.repo !== "string" ||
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

// The mutex is a folder that holds its owner's pid, start time and a random
// token. It is made whole under another name and renamed into place, so no
// one ever sees it without its owner, and a rename onto a held mutex fails.
function acquire(mutex: string, token: string): boolean {
  const tmp = `${mutex}.${randomBytes(6).toString("hex")}.new`;
  try {
    mkdirSync(tmp, { mode: 0o700 });
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") throw e;
    mkdirSync(dirname(mutex), { recursive: true, mode: 0o700 });
    mkdirSync(tmp, { mode: 0o700 });
  }
  writeFileSync(join(tmp, "owner"), token);
  try {
    // Replaces only a missing mutex, or an empty folder a crash left.
    renameSync(tmp, mutex);
    return true;
  } catch {
    rmSync(tmp, { recursive: true, force: true });
    return false;
  }
}

const ownerOf = (mutex: string): string | null => {
  try {
    return readFileSync(join(mutex, "owner"), "utf8");
  } catch {
    return null;
  }
};

// A mutex whose owner has ended, or one with no owner that is older than
// MUTEX_STALE_MS. Never one whose owner still runs: that one is waited for,
// until the deadline.
function stale(mutex: string, owner: string | null): boolean {
  if (owner === null) {
    try {
      return Date.now() - statSync(mutex).mtimeMs > MUTEX_STALE_MS;
    } catch {
      return false; // released while we looked
    }
  }
  const [pid, start] = owner.split(" ");
  const p = Number(pid);
  if (!Number.isInteger(p) || p <= 0) return true;
  try {
    process.kill(p, 0);
  } catch (e) {
    if ((e as { code?: string }).code !== "EPERM") return true;
  }
  const stat = procStat(p);
  if (!stat) return hasProc();
  return stat[0] === "Z" || stat[0] === "X" || stat[19] !== start;
}

// Moves the mutex out of the way, but only the one judged: a mutex someone
// made since goes back.
function breakMutex(mutex: string, judged: string | null) {
  const dead = `${mutex}.${randomBytes(6).toString("hex")}.dead`;
  try {
    renameSync(mutex, dead);
  } catch {
    return; // another claim moved it first
  }
  if (ownerOf(dead) !== judged) {
    try {
      renameSync(dead, mutex);
      return;
    } catch {
      // a third claim holds the name now; the moved one's owner finds it gone
    }
  }
  rmSync(dead, { recursive: true, force: true });
}

function withMutex<T>(file: string, deadline: number, fn: () => T): T {
  const mutex = file.replace(/\.json$/, ".lock");
  const token = `${process.pid} ${procStat(process.pid)?.[19] ?? "?"} ${
    randomBytes(6).toString("hex")
  }`;
  for (;;) {
    if (acquire(mutex, token)) break;
    const owner = ownerOf(mutex);
    // Never wait past the deadline: a wedged mutex must not wedge the agent.
    if (stale(mutex, owner) || Date.now() >= deadline) {
      breakMutex(mutex, owner);
      continue;
    }
    pause(10);
  }
  try {
    return fn();
  } finally {
    // Renamed away before it is emptied: an empty mutex is one a claim may
    // take, and this one is still held until it is gone from its name.
    if (ownerOf(mutex) === token) {
      const done = `${mutex}.${randomBytes(6).toString("hex")}.done`;
      try {
        renameSync(mutex, done);
        rmSync(done, { recursive: true, force: true });
      } catch {
        // broken by a claim past its deadline
      }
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
  const w = where(worktree, deadline);
  if (!w) return { kind: "missing" };
  const t = w.top;
  const now = opts.now ?? Date.now();
  const file = leaseFile(t);
  const mine: Lease = {
    session: holder.session,
    pid: holder.pid,
    start: procStat(holder.pid)?.[19] ?? null,
    updated: now,
    worktree: t,
    repo: w.repo,
  };
  const held = withMutex(file, deadline, () => {
    const other = () => {
      const cur = readLease(file);
      return cur && cur.session !== holder.session && alive(cur, now)
        ? cur
        : null;
    };
    const cur = other();
    if (cur) return cur;
    try {
      writeLease(file, mine, !existsSync(file));
    } catch (e) {
      // Two claims that broke one stale mutex together: the one that made the
      // file first holds it, unless its lease gives way like any other.
      if ((e as { code?: string }).code !== "EEXIST") throw e;
      const first = other();
      if (first) return first;
      writeLease(file, mine, false);
    }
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

// Every lease file that reads as a lease, live or not.
function leases(): { file: string; lease: Lease }[] {
  let names: string[] = [];
  try {
    names = readdirSync(leaseDir());
  } catch {
    return [];
  }
  const out: { file: string; lease: Lease }[] = [];
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const file = join(leaseDir(), n);
    const lease = readLease(file);
    if (lease) out.push({ file, lease });
  }
  return out;
}

// The live lease on the worktree that holds path, or null.
export function holderOf(path: string, opts: Options = {}): Lease | null {
  const deadline = opts.deadline ?? Date.now() + BUDGET_MS;
  const t = top(path, deadline);
  if (!t) return null;
  const l = readLease(leaseFile(t));
  return l && alive(l, opts.now ?? Date.now()) ? l : null;
}

// The heartbeat for a whole session: refreshes each lease it holds, naming its
// current process, so a resumed session keeps its worktree. A lease on a
// worktree that is gone is dropped, so it binds no one. Returns the leases
// the session still holds.
export function heartbeat(holder: Holder, opts: Options = {}): Lease[] {
  const deadline = opts.deadline ?? Date.now() + BUDGET_MS;
  const now = opts.now ?? Date.now();
  const out: Lease[] = [];
  for (const { file, lease } of leases()) {
    if (lease.session !== holder.session) continue;
    const kept = withMutex(file, deadline, () => {
      const cur = readLease(file);
      if (!cur || cur.session !== holder.session) return null;
      if (!existsSync(cur.worktree)) {
        unlinkSync(file);
        return null;
      }
      const next: Lease = cur.pid === holder.pid ? { ...cur, updated: now } : {
        ...cur,
        pid: holder.pid,
        start: procStat(holder.pid)?.[19] ?? null,
        updated: now,
      };
      writeLease(file, next, false);
      return next;
    });
    if (kept) out.push(kept);
  }
  return out;
}

// Ends every lease the session holds, as its agent's session-end event does.
export function releaseAll(session: string, opts: Options = {}): string[] {
  rmSync(madeFile(session), { force: true });
  const out: string[] = [];
  for (const { file, lease } of leases()) {
    if (lease.session !== session) continue;
    if (existsSync(lease.worktree)) {
      if (release(lease.worktree, session, opts)) out.push(lease.worktree);
    } else {
      try {
        unlinkSync(file);
        out.push(lease.worktree);
      } catch {
        // gone already
      }
    }
  }
  return out;
}

// Takes a worktree back from whoever holds it: removes the lease and runs git
// worktree unlock, so the next session claims it cleanly. A worktree folder
// that is gone loses its lease too.
export function unlock(
  worktree: string,
  opts: Options = {},
): { removed: boolean; gitUnlocked: boolean } | null {
  const deadline = opts.deadline ?? Date.now() + BUDGET_MS;
  const t = top(worktree, deadline);
  if (!t) {
    const gone = leases().filter((l) => l.lease.worktree === resolve(worktree));
    for (const g of gone) {
      try {
        unlinkSync(g.file);
      } catch {
        // gone already
      }
    }
    return gone.length ? { removed: true, gitUnlocked: false } : null;
  }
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
