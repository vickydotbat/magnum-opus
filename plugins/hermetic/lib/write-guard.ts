// The file-write guard behind hermetic, for any coding agent: a write is
// refused when it lands in the main checkout of a repository. Writes inside
// any worktree, outside every repository, or in a repository under the temp
// folder that the session does not work in pass.
//
// The path is judged where it really lands: the guard walks up to the nearest
// folder that exists and resolves it, so ../ and a symlinked folder that leads
// into the main checkout are caught. It reads the files and git's state,
// nothing else.
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import process from "node:process";
import { guardOff, optOutMessage } from "./opt-out.ts";
import { type Holder, lastMade, quote } from "./worktrees.ts";

export type Verdict = { kind: "pass" } | { kind: "deny"; message: string };
// cwd: the session's working folder. With it, a repository under the temp
// folder that the session does not work in is left alone, as a throwaway.
export type Options = {
  deadline?: number;
  cwd?: string;
  tempRoots?: string[];
};

// The temp folder by real path: TMPDIR's, or the system's, and /tmp.
export function tempRoots(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const roots = new Set<string>();
  for (const p of [env.TMPDIR || tmpdir(), "/tmp"]) {
    try {
      roots.add(realpathSync(p));
    } catch {
      // no such folder here
    }
  }
  return [...roots];
}

const under = (path: string, root: string) =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

const PASS: Verdict = { kind: "pass" };
const BUDGET_MS = 5000;

function realPath(path: string): string | null {
  let p = resolve(path);
  for (let i = 0; i < 64; i++) {
    try {
      return realpathSync(p);
    } catch {
      // not there yet, or a symlink to nowhere
    }
    let link: string | null = null;
    try {
      if (lstatSync(p).isSymbolicLink()) link = readlinkSync(p);
    } catch {
      // not there at all
    }
    if (link !== null) p = resolve(dirname(p), link);
    else {
      const up = dirname(p);
      if (up === p) return null;
      p = up;
    }
  }
  return null;
}

export const isGitConfig = (path: string): boolean => {
  let p = resolve(path);
  for (let i = 0; i < 64; i++) {
    try {
      if (!lstatSync(p).isSymbolicLink()) break;
      p = resolve(dirname(p), readlinkSync(p));
    } catch {
      break;
    }
  }
  const real = realPath(dirname(p));
  const full = real ? join(real, basename(p)) : p;
  return ["config", "config.worktree"].includes(basename(full)) &&
    full.split(/[\\/]/).includes(".git");
};

// Where a path really lands: the real top of its worktree, the repository's
// real git common folder, and whether that worktree is the main checkout. Null
// outside every repository. A path inside a .git folder is judged as the
// checkout that holds that folder.
type Place = { top: string; repo: string; main: boolean };
export function place(path: string, deadline: number): Place | null {
  let real = realPath(path);
  if (real === null) return null;
  const parts = real.split(sep);
  const g = parts.indexOf(".git");
  if (g > 0) {
    real = parts.slice(0, g).join(sep) || sep;
    // .git/worktrees/<name> belongs to that linked worktree.
    if (parts[g + 1] === "worktrees" && parts[g + 2]) {
      try {
        const link = readFileSync(
          join(real, ".git", "worktrees", parts[g + 2] as string, "gitdir"),
          "utf8",
        ).trim();
        real = realpathSync(dirname(link));
      } catch {
        // a worktree git no longer knows: judged as the main checkout
      }
    }
  }
  let dir = real;
  try {
    if (!statSync(real).isDirectory()) dir = dirname(real);
  } catch {
    return null;
  }
  const r = spawnSync(
    "git",
    [
      "--no-optional-locks",
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
      "--git-dir",
    ],
    {
      cwd: dir,
      encoding: "utf8",
      timeout: Math.max(1, Math.min(2000, deadline - Date.now())),
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    },
  );
  const [top, common, gitDir] = (r.stdout ?? "").trim().split("\n");
  if (r.status !== 0 || !top || !common || !gitDir) return null;
  try {
    const repo = realpathSync(common);
    return {
      top: realpathSync(top),
      repo,
      main: realpathSync(gitDir) === repo,
    };
  } catch {
    return null;
  }
}

const deny = (message: string): Verdict => ({ kind: "deny", message });

const mainMessage = (top: string) =>
  `hermetic: refused. This lands in the main checkout, ${top}, and an agent works only in a worktree. ` +
  `In ${top}, run git worktree add -b <name> .worktrees/<name> for a new branch, then work in .worktrees/<name>.`;

const thereMessage = (top: string, own: string) =>
  `hermetic: refused. This lands in the main checkout, ${top}, and this session works in its worktree, ${own}. ` +
  `Run it there instead: git -C ${quote(own)} <command>, or cd ${
    quote(own)
  } first.`;

// Whether a write may land at path: refused in the main checkout, allowed in
// any worktree or outside any repository.
export function guard(
  path: string,
  who?: Holder,
  opts: Options = {},
): Verdict {
  const deadline = opts.deadline ?? Date.now() + BUDGET_MS;
  const configEdit = isGitConfig(path);
  const at = place(path, deadline);
  if (!at || guardOff(at.top)) {
    return configEdit ? deny(optOutMessage) : PASS;
  }
  if (
    opts.cwd !== undefined &&
    (opts.tempRoots ?? tempRoots()).some((r) => under(at.top, r)) &&
    place(opts.cwd, deadline)?.repo !== at.repo
  ) return configEdit ? deny(optOutMessage) : PASS;
  // A repository nested inside a worktree is part of that worktree.
  const parent = place(dirname(at.top), deadline);
  if (parent && parent.repo !== at.repo && !parent.main) {
    return configEdit ? deny(optOutMessage) : PASS;
  }
  if (at.main) {
    const made = who?.session ? lastMade(who.session) : null;
    const it = made ? place(made, deadline) : null;
    const there = it && !it.main && it.top === made && it.repo === at.repo
      ? made
      : null;
    return deny(there ? thereMessage(at.top, there) : mainMessage(at.top));
  }
  if (configEdit) return deny(optOutMessage);
  return PASS;
}
