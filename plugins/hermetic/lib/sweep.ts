// Removes the worktrees under .worktrees/, or under .claude/worktrees/ where
// Claude Code's own worktree tool puts them, whose work has landed, for any
// coding agent. A worktree goes when all of these hold:
// - merging its branch into the base would leave the base's tree as it is,
//   which holds after a squash merge too;
// - its branch holds a commit made on it, so a fresh worktree stays, even
//   one that only caught up with the base;
// - it holds no uncommitted, untracked or ignored file, and is not locked,
//   unless the lock is one a Claude Code session left when it ended, or a
//   hermetic lease's lock with no live lease behind it;
// - no one has worked in it for an hour, and the session is not inside it.
// Every branch stays: removing a worktree loses only its folder. The base is
// the remote's default branch, or with no remote, the main checkout's branch.
import { spawnSync } from "node:child_process";
import {
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import process from "node:process";
import { guardOff } from "./opt-out.ts";
import { holderOf } from "./lease.ts";

export const FOLDER = ".worktrees";
const FOLDERS = [FOLDER, join(".claude", "worktrees")];

// The time the running sweep stops by; each git call ends by then, and a call
// cut short counts as a no, so a late worktree stays.
let until = Infinity;

function git(cwd: string, args: string[], timeout = 5000) {
  const r = spawnSync("git", ["--no-optional-locks", ...args], {
    cwd,
    encoding: "utf8",
    timeout: Math.max(1, Math.min(timeout, until - Date.now())),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
}

type Tree = {
  path: string;
  head: string;
  branch?: string;
  locked: boolean;
  reason?: string;
};

function list(top: string): Tree[] {
  const out: Tree[] = [];
  let cur: Tree | null = null;
  for (
    const line of git(top, ["worktree", "list", "--porcelain"]).out.split("\n")
  ) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9), head: "", locked: false };
      out.push(cur);
    } else if (!cur) continue;
    else if (line.startsWith("HEAD ")) cur.head = line.slice(5);
    else if (line.startsWith("branch refs/heads/")) cur.branch = line.slice(18);
    else if (line === "locked" || line.startsWith("locked ")) {
      cur.locked = true;
      cur.reason = line.slice(7);
    }
  }
  return out;
}

function base(top: string): string | null {
  const head = git(top, [
    "symbolic-ref",
    "--quiet",
    "refs/remotes/origin/HEAD",
  ]);
  if (head.ok && head.out) return head.out;
  const branch = git(top, ["branch", "--show-current"]).out;
  if (!branch) return null;
  const remote = `refs/remotes/origin/${branch}`;
  if (git(top, ["show-ref", "--verify", "--quiet", remote]).ok) return remote;
  return `refs/heads/${branch}`;
}

// A commit was made on the branch: its reflog holds a "commit" entry. A
// fast-forward, a pull or a reset writes another kind.
function ownCommit(top: string, branch: string): boolean {
  const r = git(top, [
    "reflog",
    "show",
    "--format=%gs",
    `refs/heads/${branch}`,
  ]);
  return r.ok &&
    r.out.split("\n").some((l) => /^commit( \([a-z]+\))?: /.test(l));
}

// shortcut: an hour since git last wrote the worktree's index or HEAD is how
// "no one is working in it" reads from state; a session that only reads files
// for longer than that loses its folder, though never its branch.
export const IDLE_MS = 60 * 60 * 1000;
function idle(path: string): boolean {
  const gitDir = git(path, ["rev-parse", "--absolute-git-dir"]);
  if (!gitDir.ok) return false;
  let last = 0;
  for (const f of ["index", "HEAD", join("logs", "HEAD")]) {
    try {
      last = Math.max(last, statSync(join(gitDir.out, f)).mtimeMs);
    } catch {
      // a file git has not written yet
    }
  }
  return last > 0 && Date.now() - last > IDLE_MS;
}

// Its commits are in the base, or it changed a file since it left the base.
// So a squash-merged branch counts, and a plan of empty commits never does.
function changed(top: string, baseRef: string, tip: string): boolean {
  if (git(top, ["merge-base", "--is-ancestor", tip, baseRef]).ok) return true;
  const fork = git(top, ["merge-base", baseRef, tip]);
  if (!fork.ok) return false;
  const diff = spawnSync(
    "git",
    ["--no-optional-locks", "diff", "--quiet", fork.out, tip],
    { cwd: top, timeout: Math.max(1, until - Date.now()), stdio: "ignore" },
  );
  return diff.status === 1;
}

function landed(top: string, baseRef: string, tip: string): boolean {
  const merged = git(top, ["merge-tree", "--write-tree", baseRef, tip]);
  if (!merged.ok) return false;
  const tree = git(top, ["rev-parse", `${baseRef}^{tree}`]);
  return tree.ok && merged.out.split("\n")[0] === tree.out;
}

// Claude Code locks the worktrees its own tool makes with the reason
// "claude session <name> (pid <id> start <time>)", the time being the one
// Linux keeps in /proc/<id>/stat. The session has ended when no process has
// that id, or, where /proc shows it, the process with that id started at
// another time. hermetic locks a leased worktree with the reason
// "hermetic lease <session> (pid <id> start <time>)"; that lock has ended
// when the worktree has no live lease, whatever pid the reason names, since a
// resumed session keeps its lease under a new pid. Any other lock stays.
function ended(reason: string | undefined, path: string): boolean {
  if ((reason ?? "").startsWith("hermetic lease ")) {
    return holderOf(path, { deadline: until }) === null;
  }
  const m = /^claude session .* \(pid (\d+) start (\d+)\)$/.exec(reason ?? "");
  if (!m) return false;
  const pid = Number(m[1]);
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as { code?: string }).code === "ESRCH";
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.replace(/^.*\) /s, "").split(" ")[19] !== m[2];
  } catch {
    return false; // running, with no start time to compare
  }
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const inside = (dir: string, path: string) =>
  dir === path || dir.startsWith(path + sep);

export type Swept = { removed: string[] };

export function sweep(
  cwd: string,
  opts: { fetch: boolean; deadline: number },
): Swept {
  if (guardOff(cwd)) return { removed: [] };
  until = opts.deadline;
  try {
    return sweepUntil(cwd, opts.fetch);
  } finally {
    until = Infinity;
  }
}

function sweepUntil(cwd: string, fetch: boolean): Swept {
  const removed: string[] = [];
  const trees = list(cwd);
  const main = trees[0];
  if (!main) return { removed };
  const top = main.path;
  const folders = FOLDERS.map((f) => join(top, f));
  const folderOf = (p: string) => folders.find((f) => p.startsWith(f + sep));
  const ours = trees.slice(1).filter((t) => folderOf(t.path));
  if (!ours.length) return { removed };
  if (fetch && git(top, ["remote"]).out.split("\n").includes("origin")) {
    git(top, ["fetch", "--prune", "--quiet", "origin"], 15000); // offline: judge by the refs there are
  }
  const baseRef = base(top);
  if (!baseRef) return { removed };
  const here = real(cwd);
  for (const t of ours) {
    if (Date.now() >= until) break;
    if (
      t.locked &&
      (t.reason ?? "").startsWith("hermetic lease ") &&
      ended(t.reason, t.path) &&
      git(top, ["worktree", "unlock", t.path]).ok
    ) {
      t.locked = false;
      t.reason = undefined;
    }
    if (t.locked && !ended(t.reason, t.path)) continue;
    if (!t.branch || inside(here, real(t.path))) continue;
    if (!ownCommit(top, t.branch) || !idle(t.path)) continue;
    if (!changed(top, baseRef, t.head)) continue;
    if (!landed(top, baseRef, t.head)) continue;
    const status = git(t.path, [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignored",
    ]);
    if (!status.ok || status.out !== "") continue;
    // status hides a file marked assume-unchanged (a lowercase tag) or
    // skip-worktree (S), and an edit in it would go with the folder.
    const flags = git(t.path, ["ls-files", "-v"]);
    if (!flags.ok || /^([a-z]|S) /m.test(flags.out)) continue;
    if (until - Date.now() < 1000) break;
    if (t.locked && !git(top, ["worktree", "unlock", t.path]).ok) continue;
    const gone = git(top, ["worktree", "remove", t.path], 10000);
    if (!gone.ok) {
      if (t.locked && !(t.reason ?? "").startsWith("hermetic lease ")) {
        git(top, ["worktree", "lock", "--reason", t.reason ?? "", t.path]);
      }
      continue;
    }
    removed.push(t.path);
    // A nested branch name, such as feat/x, leaves feat/ behind.
    const folder = folderOf(t.path) as string;
    for (let d = dirname(t.path); d.startsWith(folder + sep); d = dirname(d)) {
      try {
        if (readdirSync(d).length) break;
        rmdirSync(d);
      } catch {
        break;
      }
    }
  }
  return { removed };
}
