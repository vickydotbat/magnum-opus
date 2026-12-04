// Worktree discovery and per-session created-worktree memory for hermetic.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";

const BUDGET_MS = 5000;

export type Holder = { session: string };

export const quote = (s: string) =>
  /^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'";

export function git(
  cwd: string,
  args: string[],
  timeout = 5000,
): { ok: boolean; out: string } {
  const r = spawnSync("git", ["--no-optional-locks", ...args], {
    cwd,
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
}

export type Worktree = {
  path: string;
  head: string;
  branch?: string;
  locked: boolean;
  reason?: string;
};

function stateDir(): string {
  const base = process.env.XDG_STATE_HOME ||
    join(homedir(), ".local", "state");
  return join(base, "hermetic");
}

// The worktree a branch-change rewrite last made for a session, so a later
// refusal in that repository's main checkout can name it.
const madeFile = (session: string) =>
  join(
    stateDir(),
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

export function listWorktrees(
  cwd: string,
  deadline = Date.now() + BUDGET_MS,
): Worktree[] {
  const r = spawnSync(
    "git",
    ["--no-optional-locks", "worktree", "list", "--porcelain"],
    {
      cwd,
      encoding: "utf8",
      timeout: Math.max(1, Math.min(2000, deadline - Date.now())),
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    },
  );
  if (r.status !== 0) return [];
  const out: Worktree[] = [];
  let cur: Worktree | null = null;
  for (const line of (r.stdout ?? "").trim().split("\n")) {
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
