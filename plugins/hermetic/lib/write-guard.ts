// The file-write guard behind hermetic, for any coding agent: a session
// writes only inside the one worktree it holds in a repository. A write is
// refused when it lands in the main checkout, in a worktree other than the
// session's own, or in a worktree another live session holds. A session with
// no worktree in a repository yet claims the free worktree it first writes
// in. A path outside every repository passes, as does one in a repository
// under the temp folder that the session does not work in.
//
// The path is judged where it really lands: the guard walks up to the nearest
// folder that exists and resolves it, so ../ and a symlinked folder that leads
// out of the worktree are caught. It reads the files and git's state, nothing
// else.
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
import { fileURLToPath } from "node:url";
import {
  claim,
  heartbeat,
  type Holder,
  holderOf,
  lastMade,
  type Lease,
} from "./lease.ts";

export type Verdict = { kind: "pass" } | { kind: "deny"; message: string };
// cwd: the session's working folder. With it, a repository under the temp
// folder that the session does not work in is left alone, as a throwaway.
export type Options = {
  now?: number;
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
const lib = dirname(fileURLToPath(import.meta.url));

export const quote = (s: string) =>
  /^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'";

// The command a person runs to take a worktree back from its session.
export const unlockCommand = (worktree: string) =>
  `${quote(join(lib, "run-ts"))} ${quote(join(lib, "lease.ts"))} unlock ${
    quote(worktree)
  }`;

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

const isGitConfig = (path: string): boolean => {
  const real = realPath(dirname(resolve(path)));
  const full = real ? join(real, basename(resolve(path))) : resolve(path);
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

export const heldMessage = (top: string, l: Lease) =>
  `hermetic: refused. ${top} is the worktree of another live session, ${l.session} (pid ${l.pid}), and two sessions never share one. ` +
  `Work in your own worktree. If the person wants this one back, ask them to run: ${
    unlockCommand(top)
  }`;

const ownMessage = (target: string, own: Lease) =>
  `hermetic: refused. ${target} is outside this session's worktree, ${own.worktree}, and a session writes only in its own. ` +
  `Work there. If this session has finished there and moved on, as after a branch change made a new worktree, free it yourself, then try again: ${
    unlockCommand(own.worktree)
  }`;

const mainMessage = (top: string) =>
  `hermetic: refused. This lands in the main checkout, ${top}, and an agent works only in a worktree. ` +
  `In ${top}, run git worktree add -b <name> .worktrees/<name> for a new branch, then work in .worktrees/<name>.`;

const thereMessage = (top: string, own: string) =>
  `hermetic: refused. This lands in the main checkout, ${top}, and this session works in its worktree, ${own}. ` +
  `Run it there instead: git -C ${quote(own)} <command>, or cd ${
    quote(own)
  } first.`;

// Whether a session may change what is at path, claiming a free worktree for
// a session that holds none in its repository yet.
export function guard(path: string, who: Holder, opts: Options = {}): Verdict {
  const deadline = opts.deadline ?? Date.now() + BUDGET_MS;
  const now = opts.now ?? Date.now();
  const configEdit = isGitConfig(path);
  const at = place(path, deadline);
  if (!at || guardOff(at.top)) {
    return configEdit ? deny(optOutMessage) : PASS;
  }
  const mine = heartbeat(who, { deadline, now });
  const own = mine.find((l) => l.repo === at.repo);
  const held = holderOf(at.top, { deadline, now });
  if (held && held.session !== who.session) {
    return deny(heldMessage(at.top, held));
  }
  if (
    opts.cwd !== undefined &&
    (opts.tempRoots ?? tempRoots()).some((r) => under(at.top, r)) &&
    place(opts.cwd, deadline)?.repo !== at.repo
  ) return configEdit ? deny(optOutMessage) : PASS;
  // Another repository nested in the session's own worktree is part of it.
  if (
    mine.some((l) => l.repo !== at.repo && at.top.startsWith(l.worktree + sep))
  ) return configEdit ? deny(optOutMessage) : PASS;
  if (at.main) {
    // The session's worktree in this repository: the one it holds, or the
    // one a branch change it made was rewritten into.
    // A worktree the rewrite never made, or one since removed, is not named.
    const made = lastMade(who.session);
    const it = made ? place(made, deadline) : null;
    const there = own?.worktree ??
      (it && !it.main && it.top === made && it.repo === at.repo ? made : null);
    return deny(there ? thereMessage(at.top, there) : mainMessage(at.top));
  }
  if (configEdit) return deny(optOutMessage);
  if (own && own.worktree !== at.top) return deny(ownMessage(at.top, own));
  if (own || held) return PASS;
  const c = claim(at.top, who, { deadline, now });
  if (c.kind === "denied") return deny(heldMessage(at.top, c.holder));
  return PASS;
}
